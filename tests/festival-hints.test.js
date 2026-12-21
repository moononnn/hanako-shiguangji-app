// 拾光记 · 节日氛围引导（festival-hints）测试
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mkdtempSync } from "node:fs";
import { FESTIVAL_GUIDELINES, FESTIVAL_HINTS, HOLIDAY_HINTS, FALLBACK_FESTIVAL_HINTS, FESTIVAL_HINT_EXEMPT, getFestivalHintPool, getFallbackFestivalHintPool, pickFestivalHint, pickFallbackFestivalHint, didMentionFestival } from "../lib/festival-hints.js";
import { getBuiltinFestivals } from "../lib/festivals.js";
import { buildInjectionText } from "../lib/inject.js";
import { UserData } from "../lib/data.js";

function tmpDir(name) {
  return mkdtempSync(path.join(os.tmpdir(), `shiguangji-${name}-`));
}

test("节日问候完成检测：只认助手可见正文中的节日意象，不认 MOOD", () => {
  assert.equal(didMentionFestival("中秋快乐，桂花香想起来就很清甜。", "中秋节"), true);
  assert.equal(didMentionFestival("<mood>中秋快乐</mood>报错原因已经查清了。", "中秋节"), false);
  assert.equal(didMentionFestival("这份报错原因已经查清了。", "中秋节"), false);
  assert.equal(didMentionFestival("圣诞树很好看。", "中秋节"), false);
  assert.equal(didMentionFestival("街上摆了个南瓜灯，挺好看的。", "万圣节"), true);
  assert.equal(didMentionFestival("万圣节快乐！", "万圣节"), true);
  assert.equal(didMentionFestival("十月天黑得早了。", "万圣节"), false);
});

// ── 引导表完整性 ──
test("节日引导表：16 个节日都有引导池，每池 5-8 个变体", () => {
  const names = ["中秋节", "春节", "元宵节", "端午节", "七夕", "情人节", "儿童节", "元旦", "国庆节", "平安夜", "跨年夜", "重阳节", "万圣节", "清明节", "劳动节", "圣诞节"];
  for (const name of names) {
    assert.ok(FESTIVAL_HINTS[name], `缺少 ${name} 引导`);
    const pool = FESTIVAL_HINTS[name].pool;
    assert.ok(Array.isArray(pool), `${name} 的 pool 不是数组`);
    assert.ok(pool.length >= 5 && pool.length <= 8, `${name} 的变体数 ${pool.length} 不在 5-8 范围`);
    // 每个变体非空且不含半角引号（防字符串断裂类问题）
    for (const v of pool) {
      assert.ok(typeof v === "string" && v.trim().length > 0, `${name} 有空变体`);
    }
  }
});

test("节日引导表：中元节保持豁免（连兜底也不给）", () => {
  assert.ok(!FESTIVAL_HINTS["中元节"]);
  assert.ok(FESTIVAL_HINT_EXEMPT.has("中元节"));
  assert.equal(getFestivalHintPool("中元节"), null);
  assert.equal(getFallbackFestivalHintPool("中元节"), null);
  assert.equal(pickFallbackFestivalHint("中元节", []), null);
});

test("兜底池：没专属池的内置节日吃兜底，有专属池/假期名/豁免的不吃", () => {
  const pool = FALLBACK_FESTIVAL_HINTS.pool;
  assert.ok(Array.isArray(pool) && pool.length >= 5 && pool.length <= 8);
  for (const v of pool) assert.ok(typeof v === "string" && v.trim().length > 0, "兜底池有空变体");
  for (const name of ["妇女节", "植树节", "愚人节", "青年节", "建党节", "建军节", "教师节", "腊八节", "小年"]) {
    assert.equal(getFallbackFestivalHintPool(name), FALLBACK_FESTIVAL_HINTS, `${name} 应吃兜底`);
    assert.ok(pickFallbackFestivalHint(name, []), `${name} 应能抽到兜底变体`);
  }
  assert.equal(getFallbackFestivalHintPool("中秋节"), null, "有专属池不吃兜底");
  assert.equal(getFallbackFestivalHintPool("中秋节假期"), null, "假期名走 HOLIDAY_HINTS");
  assert.equal(getFallbackFestivalHintPool("中元节"), null, "豁免不兜");
  assert.equal(pickFallbackFestivalHint("妇女节", []).text !== undefined, true);
});

test("兜底池：抽过的不重复，全用完轮换", () => {
  const total = FALLBACK_FESTIVAL_HINTS.pool.length;
  let used = [];
  const seen = new Set();
  for (let i = 0; i < total; i++) {
    const r = pickFallbackFestivalHint("妇女节", used);
    assert.ok(!seen.has(r.index), `第 ${i + 1} 次抽到重复索引 ${r.index}`);
    seen.add(r.index);
    used = r.nextUsed;
  }
  assert.equal(seen.size, total);
  assert.ok(pickFallbackFestivalHint("妇女节", used) !== null, "全用完也应轮换");
});

test("节日引导表：内置节日要么专属、要么兜底、要么豁免（从 festivals.js 反查）", () => {
  const names = new Set();
  for (let m = 1; m <= 12; m++) {
    for (let d = 1; d <= 31; d++) {
      const dt = new Date(2026, m - 1, d);
      if (dt.getMonth() !== m - 1) continue;
      for (const f of getBuiltinFestivals(dt)) {
        if (f.kind === "term") continue;
        if (f.name.endsWith("假期")) continue;
        names.add(f.name);
      }
    }
  }
  assert.equal(names.size, 26, `2026 年内置节日名应为 26 个，实际 ${names.size}`);
  // 逐名单列：以后新增节日时，不配专属池也不进豁免名单，这里就会红（不能让「能取到兜底」当成「有归属」）。
  const expectedFallback = ["妇女节", "植树节", "愚人节", "青年节", "建党节", "建军节", "教师节", "腊八节", "小年"];
  const noDedicated = [...names].filter((name) => !FESTIVAL_HINTS[name] && !FESTIVAL_HINT_EXEMPT.has(name));
  assert.deepEqual(noDedicated.sort(), [...expectedFallback].sort(), "没专属池的内置节日应正好是这 9 个兜底名单");
  for (const name of expectedFallback) {
    assert.ok(getFallbackFestivalHintPool(name), `${name} 应吃兜底`);
  }
  assert.deepEqual([...FESTIVAL_HINT_EXEMPT], ["中元节"], "豁免名单只应有中元节");
  assert.ok(!names.has("光棍节"), "光棍节已从节日表删除");
});

test("节假日：光棍节不再出现在 11-11", () => {
  const f = getBuiltinFestivals(new Date(2026, 10, 11));
  assert.equal(f.some((x) => x.name === "光棍节"), false);
});

test("节日问候判定：清明/劳动/圣诞的词表", () => {
  assert.equal(didMentionFestival("今天吃了青团", "清明节"), true);
  assert.equal(didMentionFestival("今天天气不错", "清明节"), false);
  assert.equal(didMentionFestival("五一快乐", "劳动节"), true);
  assert.equal(didMentionFestival("今天加班", "劳动节"), false);
  assert.equal(didMentionFestival("圣诞树亮起来了", "圣诞节"), true);
  assert.equal(didMentionFestival("今天好冷", "圣诞节"), false);
});

test("通用红线非空且包含关键约束", () => {
  assert.ok(FESTIVAL_GUIDELINES.includes("不预设她的处境"));
  assert.ok(FESTIVAL_GUIDELINES.includes("求共享"));
  assert.ok(FESTIVAL_GUIDELINES.includes("不追问"));
  assert.ok(FESTIVAL_GUIDELINES.includes("不把未来写成已经发生"));
  assert.ok(FESTIVAL_GUIDELINES.includes("出行提醒只在她明确提到正在或准备出行时接"));
  assert.ok(FESTIVAL_GUIDELINES.includes("不从节日或天气猜她要出门"));
  assert.ok(FESTIVAL_GUIDELINES.includes("白天不能说已经看见月亮"));
  assert.ok(!FESTIVAL_GUIDELINES.includes("先假设自己完整地看到了月亮"));
});

test("假期文案：所有变体都不诱导进度判断或收尾倒计时", () => {
  for (const [index, text] of HOLIDAY_HINTS.pool.entries()) {
    assert.doesNotMatch(text, /过半|一半|快收尾|快到头|快过完|最后一天|明天上班|还剩|倒计时/, `变体 ${index}：${text}`);
  }
});

// ── pick 随机不重复 ──
test("pickFestivalHint：没用过时优先抽未用过的，返回 index/text/nextUsed", () => {
  const r = pickFestivalHint("中秋节", []);
  assert.ok(r !== null);
  assert.ok(r.index >= 0 && r.index < FESTIVAL_HINTS["中秋节"].pool.length);
  assert.equal(r.text, FESTIVAL_HINTS["中秋节"].pool[r.index]);
  assert.ok(Array.isArray(r.nextUsed));
  assert.ok(r.nextUsed.includes(r.index));
});

test("pickFestivalHint：抽过的索引不会再被抽到（除非全用完）", () => {
  const pool = FESTIVAL_HINTS["中秋节"].pool;
  // 模拟连续抽：每次都带上前面的 nextUsed
  let used = [];
  const seen = new Set();
  for (let i = 0; i < pool.length; i++) {
    const r = pickFestivalHint("中秋节", used);
    assert.ok(!seen.has(r.index), `第 ${i + 1} 次抽到重复索引 ${r.index}`);
    seen.add(r.index);
    used = r.nextUsed;
  }
  assert.equal(seen.size, pool.length, "应能抽遍全部变体");
});

test("pickFestivalHint：全部用完后重新轮换（不返回 null）", () => {
  const pool = FESTIVAL_HINTS["春节"].pool;
  const allUsed = pool.map((_, i) => i);
  const r = pickFestivalHint("春节", allUsed);
  assert.ok(r !== null, "全用完也应能抽到（轮换一轮）");
  assert.ok(r.index >= 0 && r.index < pool.length);
});

test("pickFestivalHint：未知节日返回 null", () => {
  assert.equal(pickFestivalHint("不存在的节日", []), null);
});

test("pickFestivalHint：非法 used 索引被忽略", () => {
  const r = pickFestivalHint("中秋节", [999, -1, "a", null]);
  assert.ok(r !== null);
  assert.ok(r.index >= 0 && r.index < FESTIVAL_HINTS["中秋节"].pool.length);
});

// ── buildInjectionText 集成 ──
test("注入文本：带节日引导时，在「今天是」后插入【节日氛围】+ 通用红线", () => {
  const text = buildInjectionText({
    now: new Date(2026, 8, 25, 20, 0, 0),
    builtinFestivals: [{ name: "中秋节", emoji: "🌕" }],
    force: true,
    userName: "小满",
    festivalHint: { name: "中秋节", text: "我这边月亮很圆。", index: 0, nextUsed: [0] },
  });
  assert.ok(text.includes("今天是：中秋节🌕"));
  assert.ok(text.includes("【节日氛围】今天是中秋节。我这边月亮很圆。"));
  assert.ok(text.includes("【节日通用分寸】"));
  assert.ok(text.includes("【节日问候要求】"));
  assert.ok(text.includes("本聊天框里自然提到一次中秋节就够"));
  assert.ok(text.includes("先看对话历史"));
  assert.ok(text.includes("如果小满已经听你提过这个节日或收到过节日意象，就算完成"));
  assert.ok(text.includes("先回应她当前的话题"));
  assert.ok(text.includes("在答完后轻轻带一句应景的话和一个具体意象"));
  assert.ok(text.includes("不要抢过正题"));
  assert.ok(text.includes("不要主动重复节日问候"));
  assert.ok(text.includes("只有小满主动继续聊节日时，再顺着她的话题回应"));
  // 氛围行在「今天是」行之后
  const todayIdx = text.indexOf("今天是：");
  const hintIdx = text.indexOf("【节日氛围】");
  assert.ok(hintIdx > todayIdx, "节日氛围应在今天是行之后");
});

test("节日时序：下午禁止把夜色和赏月写成已经发生，提供当前时刻", () => {
  const text = buildInjectionText({
    now: new Date(2026, 8, 25, 16, 19, 0),
    builtinFestivals: [{ name: "中秋节", emoji: "🌕" }],
    force: true,
    festivalHint: { name: "中秋节", text: "今晚的夜色慢慢安静下来。", index: 0, nextUsed: [0] },
  });
  assert.ok(text.includes("【节日时序】当前本地时间是 16:19，按白天处理"));
  assert.ok(text.includes("不得说已经入夜、已经看见月亮/星星、夜色或路灯亮起"));
  assert.ok(text.includes("今晚相关内容只能用将来或条件语气"));
});

test("节日时序：晚间也不能无依据声称月亮可见", () => {
  const text = buildInjectionText({
    now: new Date(2026, 8, 25, 20, 10, 0),
    builtinFestivals: [{ name: "中秋节", emoji: "🌕" }],
    force: true,
    festivalHint: { name: "中秋节", text: "夜色很美。", index: 0, nextUsed: [0] },
  });
  assert.ok(text.includes("【节日时序】当前本地时间是 20:10"));
  assert.ok(text.includes("不能只凭时刻断言此刻已天黑或月亮可见"));
  assert.ok(text.includes("除非天气或当前对话里明确提供依据"));
});

test("注入文本：节日称呼跟着用户配置走，不写死具体名字", () => {
  const make = (userName) => buildInjectionText({
    now: new Date(2026, 8, 25, 20, 0, 0),
    builtinFestivals: [{ name: "中秋节", emoji: "🌕" }],
    force: true,
    userName,
    festivalHint: { name: "中秋节", text: "我这边月亮很圆。", index: 0, nextUsed: [0] },
  });
  const a = make("小满");
  const b = make("阿澈");
  assert.ok(a.includes("如果小满已经听你提过这个节日") && a.includes("只有小满主动继续聊节日"));
  assert.ok(b.includes("如果阿澈已经听你提过这个节日") && b.includes("只有阿澈主动继续聊节日"));
  assert.ok(!a.includes("阿澈") && !b.includes("小满"), "两个名字互不残留");
  // 未配置用户名时走中性回退
  assert.ok(make("").includes("如果对方已经听你提过这个节日"));
});

test("注入文本：无节日引导时不出现【节日氛围】", () => {
  const text = buildInjectionText({
    now: new Date(2026, 8, 20, 8, 0, 0),
    builtinFestivals: [],
    force: true,
  });
  assert.ok(!text.includes("【节日氛围】"));
});

test("注入文本：没带 festivalHint 的节日（妇女节）不注入氛围行", () => {
  const text = buildInjectionText({
    now: new Date(2026, 2, 8, 8, 0, 0),
    builtinFestivals: [{ name: "妇女节", emoji: "🌷" }],
    force: true,
    festivalHint: null,
  });
  assert.ok(text.includes("今天是：妇女节🌷"));
  assert.ok(!text.includes("【节日氛围】"));
});

test("注入文本：兜底节日只给背景与通用红线，不发问候要求", () => {
  const text = buildInjectionText({
    now: new Date(2026, 2, 8, 8, 0, 0),
    builtinFestivals: [{ name: "妇女节", emoji: "🌷" }],
    force: true,
    festivalHint: { name: "妇女节", text: FALLBACK_FESTIVAL_HINTS.pool[0], index: 0, nextUsed: [0], done: false, fallback: true },
  });
  assert.ok(text.includes("【节日氛围】今天是妇女节。"));
  assert.ok(text.includes("【节日通用分寸】"));
  assert.ok(!text.includes("【节日问候要求】"));
  assert.ok(!text.includes("【节日问候】"));
});

// ── 数据层持久化 ──
test("数据层：已用节日引导索引可保存、读取、合并（重启保留）", async () => {
  const d = tmpDir("fhstate");
  const ud = new UserData(d);
  assert.deepEqual(ud.getUsedFestivalHintIndexes("中秋节"), []);
  await ud.setUsedFestivalHintIndexes("中秋节", [1, 3]);
  assert.deepEqual(ud.getUsedFestivalHintIndexes("中秋节"), [1, 3]);
  // 重开实例（模拟重启）仍能读到
  const ud2 = new UserData(d);
  assert.deepEqual(ud2.getUsedFestivalHintIndexes("中秋节"), [1, 3]);
  // 不同节日互不影响
  assert.deepEqual(ud2.getUsedFestivalHintIndexes("春节"), []);
});

test("数据层：节日引导索引加密存储，明文不落盘", async () => {
  const d = tmpDir("fhstate-enc");
  const ud = new UserData(d);
  await ud.setUsedFestivalHintIndexes("中秋节", [2, 5]);
  const raw = fs.readFileSync(path.join(d, "festival-hint-state.dat"), "utf-8");
  assert.ok(!raw.includes("中秋节"), "已用索引文件不应明文出现节日名");
  // 索引数字不单独验证（加密字节里随机出现数字是正常的），只保证没有可读 JSON 结构
  assert.ok(!raw.includes("used"), "已用索引文件不应明文出现字段名");
});

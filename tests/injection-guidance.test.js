import { test } from "node:test";
import assert from "node:assert/strict";
import { buildInjectionText } from "../lib/inject.js";

process.env.TZ = "Asia/Shanghai";
const now = new Date(2026, 9, 12, 7, 22);
const userName = "小满";
const count = (text, fragment) => text.split(fragment).length - 1;
// 事实边界只划「这一段材料」，不能自称关于今天的全部材料：那样会连带否认当前对话与工具查过的东西。
const FACT_BOUNDARY = "以上是这次带给你的今日背景，到这段材料为止";

// 2026-12-05：近期档案注入整套下线——Hana 那边自带的记忆已经按段记着「最近在做什么」，
// 拾光记再带一份同一批对话的摘要，等于把同一锅饭热两遍。做册（日记页）与对外快照都还在，
// 停掉的只是往对话里塞的这一路。下面第一条就是钉这个：旧调用参数喂进来也不再出现档案块。
test("注入：不再夹带近期档案，旧调用参数也不认", () => {
  const legacy = {
    now,
    force: true,
    userName,
    summary: { date: "2026-10-11", text: "旧总结里的句子" },
    recentSummaries: [{ date: "2026-10-10", agentId: "partner-one", text: "聊了窗外的小雨" }],
    recentSummaryOptions: { currentAgentId: "partner-one", proactiveDate: "2026-10-11", userName },
  };
  const text = buildInjectionText(legacy);
  assert.ok(text.includes("【今日时光】2026年10月12日星期一 07:22"), text);
  assert.ok(!text.includes("已收好的生活日回顾"), "旧总结块要删干净");
  assert.ok(!text.includes("【历史档案"), "近期档案块要删干净");
  assert.ok(!text.includes("【近期回忆】"), "近期回忆块要删干净");
  assert.ok(!text.includes("聊了窗外的小雨"), "档案正文不许再进上下文");
  assert.ok(!text.includes("旧总结里的句子"), "旧总结正文不许再进上下文");
  // 档案带出来的那串日期宪法一并收掉：没有档案就没有「档案日期」要对齐。
  assert.ok(!text.includes("日期硬约束适用于所有可见回复和 MOOD"), text);
  assert.equal(count(text, FACT_BOUNDARY), 1, "事实边界还在，且只出现一次");
});

test("注入：空情境不强行注入，强制时才给时间行", () => {
  const empty = buildInjectionText({ now, userName });
  assert.equal(empty, null, "只有时间行且非强制：不注入");
  const forced = buildInjectionText({ now, userName, force: true });
  assert.ok(forced.includes("【今日时光】2026年10月12日星期一 07:22"), forced);
  assert.ok(forced.includes("以上为今日时光背景"), forced);
});

test("注入：称呼跟着传进来的用户名走，不写死具体名字", () => {
  const text = buildInjectionText({
    now,
    userName,
    force: true,
    festivalHint: { name: "重阳节", text: "登高、菊花", index: 0, nextUsed: [0], done: false },
  });
  assert.ok(text.includes(`本聊天框里自然提到一次重阳节就够`), text);
  assert.ok(text.includes("先回应她当前的话题"), "节日问候里说的是「她」，不硬点名");
});

test("事实边界只到这段材料为止，不否认当前对话与工具查过的结果", () => {
  const text = buildInjectionText({ now, force: true, userName });
  assert.ok(!text.includes("全部材料"), "不能自称关于今天的全部材料");
  assert.match(text, /当前对话里小满刚说过的事/);
  assert.match(text, /工具验证过的结果都算数/);
  assert.match(text, /不能拿这段材料去否认它们/);
  assert.match(text, /不要顺着猜/, "防编造的底线不能拆");
});

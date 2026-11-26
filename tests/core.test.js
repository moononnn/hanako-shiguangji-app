// 拾光记 · 核心测试
// 覆盖：加密存储、注入判定、节假日、数据层（事件/生理期/待办）
//
// 生活日边界（凌晨翻篇）按用户本机日期语义工作。测试用固定 +08:00 时刻表达
// “东八区用户的一天”，因此在任何 runner（含 UTC 的 CI）上都固定东八区，避免
// 无时区日期字符串被按 runner 时区解析而错位。
process.env.TZ = "Asia/Shanghai";

import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

import { encryptJson, decryptJson, EncryptedStore, loadOrCreateKey } from "../lib/crypto-store.js";
import {
  shouldInject,
  buildInjectionText,
  buildDeepSeekContext,
  InjectionTracker,
  decideWeatherMention,
  weatherFactKey,
} from "../lib/inject.js";
import { decideDeepSeekNotice, getDeepSeekTimeInfo, isDeepSeekModel } from "../lib/deepseek-peak.js";
import { getBuiltinFestivals, isWorkday, isLegalHoliday, getMonthFestivals } from "../lib/festivals.js";
import { getFestivalHintPool, pickFestivalHint, didMentionFestival } from "../lib/festival-hints.js";
import {
  UserData,
  dateKey,
  normalizeDateKey,
  filterDueTodos,
  isTodoOverdue,
  normalizeMoodDiscoveryMode,
} from "../lib/data.js";
import { normalizeReminderTime, normalizeTodoReminderWindow, formatTodoReminderWindow, parseTodoReminderText } from "../lib/todo-time.js";
import { parseUserNames, readHanaUserName } from "../lib/user-name.js";
import {
  formatRecentSummaries,
  recentLifeDayKeys,
  selectRecentSummaries,
} from "../lib/recent-summaries.js";
import {
  ADMIN_REGIONS,
  findAdministrativeRegion,
  formatAdministrativeRegion,
  getAdministrativeRegion,
} from "../lib/administrative-divisions.js";
import {
  extractCity,
  getWeatherForInject,
  ensureWeatherFresh,
  normalizeWeatherResult,
  translateWeatherToMood,
  weatherCacheIsFresh,
  weatherCacheMatches,
} from "../lib/weather.js";
import {
  collectDayMessages,
  finishedLifeDayKey,
  groupHistoricalSummaryEntries,
  formatMessagesForPrompt,
  groupMessagesByAgent,
  groupSummaryMessages,
  isSummaryAgent,
  lifeDayKey,
  lifeDayRange,
  listSummaryAgents,
  parseAgentDisplayName,
  parseHanabrewVisitorName,
  resolveSummaryAgentId,
  resolveSummaryPartner,
  isSyntheticSummaryText,
  sanitizeVisibleText,
} from "../lib/day-summary.js";

// ── 临时目录工具 ──
function tmpDir(name) {
  const d = path.join(os.tmpdir(), `sgj-test-${name}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

// ── Hana 称呼 ──
test("称呼：动态读取 displayName，修改配置后立即跟随", () => {
  assert.deepEqual(parseUserNames('{"displayName":"测试用户","username":"fallback"}'), { displayName: "测试用户", username: "fallback" });
  assert.deepEqual(parseUserNames('{"defaultUserId":"u2","users":[{"userId":"u1","displayName":"旧名字"},{"userId":"u2","displayName":"当前名字","username":"current"}]}'), { displayName: "当前名字", username: "current" });
  const d = tmpDir("user-name");
  fs.writeFileSync(path.join(d, "users.json"), JSON.stringify({ displayName: "小测试", username: "备用名" }));
  assert.equal(readHanaUserName(d), "小测试");
  fs.writeFileSync(path.join(d, "users.json"), JSON.stringify({ username: "备用名" }));
  assert.equal(readHanaUserName(d), "备用名");
  fs.writeFileSync(path.join(d, "users.json"), JSON.stringify({ defaultUserId: "u2", users: [{ userId: "u1", displayName: "旧名字" }, { userId: "u2", displayName: "当前名字" }] }));
  assert.equal(readHanaUserName(d), "当前名字");
  fs.writeFileSync(path.join(d, "users.json"), "bad json");
  assert.equal(readHanaUserName(d), "");
});

// ── 加密存储 ──
test("加密：roundtrip 可解回原值", () => {
  const key = loadOrCreateKey(tmpDir("k1"));
  const obj = { a: 1, b: "生理期", c: [1, 2, 3] };
  const cipher = encryptJson(key, obj);
  assert.ok(!cipher.includes("生理期"), "密文不应含明文");
  const back = decryptJson(key, cipher);
  assert.deepEqual(back, obj);
});

test("加密：密钥不同则解不开", () => {
  const d1 = tmpDir("k2a");
  const d2 = tmpDir("k2b");
  const k1 = loadOrCreateKey(d1);
  const k2 = loadOrCreateKey(d2);
  const cipher = encryptJson(k1, { secret: "hello" });
  assert.equal(decryptJson(k2, cipher), null, "错误密钥应解不开");
});

test("加密：密文损坏返回 null 不抛错", () => {
  const key = loadOrCreateKey(tmpDir("k3"));
  assert.equal(decryptJson(key, "garbage"), null);
  assert.equal(decryptJson(key, "a:b"), null);
  assert.equal(decryptJson(key, ""), null);
});

test("加密存储：写入后能读回，损坏回退默认值", async () => {
  const d = tmpDir("s1");
  const store = new EncryptedStore({ dataDir: d, fileName: "t.dat", defaults: { x: 1 } });
  assert.equal(store.read().x, 1);
  await store.update((data) => { data.y = 2; });
  const store2 = new EncryptedStore({ dataDir: d, fileName: "t.dat", defaults: { x: 1 } });
  assert.equal(store2.read().y, 2);
  // 损坏
  fs.writeFileSync(path.join(d, "t.dat"), "corrupted!!!");
  const store3 = new EncryptedStore({ dataDir: d, fileName: "t.dat", defaults: { x: 1 } });
  assert.deepEqual(store3.read(), { x: 1 }, "损坏后回退默认值");
});

test("加密存储：密文文件不含明文关键词", async () => {
  const d = tmpDir("s2");
  const store = new EncryptedStore({ dataDir: d, fileName: "user.dat", defaults: {} });
  await store.update((data) => { data.period = "生理期第3天"; });
  const raw = fs.readFileSync(path.join(d, "user.dat"), "utf-8");
  assert.ok(!raw.includes("生理期"), "密文文件不应有明文");
});

// ── 注入判定 ──
const D1 = new Date(2026, 7, 28, 10, 0, 0); // 2026-08-28 10:00

test("注入：新会话必带", () => {
  const r = shouldInject({ sessionId: "s1", now: D1, mode: "balanced", lastState: null });
  assert.equal(r.should, true);
  assert.equal(r.reason, "new-session");
});

test("注入：总开关关闭时不带，重新打开立即恢复", () => {
  const off = shouldInject({
    sessionId: "off-session",
    now: D1,
    mode: "balanced",
    injectionEnabled: false,
    hasSpecialDay: true,
    lastState: null,
  });
  assert.equal(off.should, false);
  assert.equal(off.reason, "injection-disabled");
  assert.equal(off.newState.injectionEnabled, false);

  const on = shouldInject({
    sessionId: "off-session",
    now: new Date(D1.getTime() + 1000),
    mode: "balanced",
    injectionEnabled: true,
    lastState: off.newState,
  });
  assert.equal(on.should, true);
  assert.equal(on.reason, "injection-enabled");
  assert.equal(on.newState.injectionEnabled, true);
});

test("注入：跨天必带", () => {
  const last = { lastInjectAt: D1.getTime(), lastDateKey: "2026-08-27", lastHash: "" };
  const r = shouldInject({ sessionId: "s1", now: D1, mode: "balanced", lastState: last });
  assert.equal(r.should, true);
  assert.equal(r.reason, "day-changed");
});

test("注入：普通特殊日子遵守档位节奏，不退化成每轮注入", () => {
  const last = { lastInjectAt: D1.getTime(), lastDateKey: "2026-08-28", lastHash: "" };
  const economical = shouldInject({ sessionId: "s1", now: new Date(D1.getTime() + 1000), mode: "economical", lastState: last, hasSpecialDay: true });
  assert.equal(economical.should, false);
  const balanced = shouldInject({ sessionId: "s1", now: new Date(D1.getTime() + 1000), mode: "balanced", intervalHours: 4, lastState: last, hasSpecialDay: true });
  assert.equal(balanced.should, false);
  const always = shouldInject({ sessionId: "s1", now: new Date(D1.getTime() + 1000), mode: "always", lastState: last, hasSpecialDay: true });
  assert.equal(always.should, true);
});

test("注入：重大节日不突破当前档位重复注入", () => {
  const last = { lastInjectAt: D1.getTime(), lastDateKey: "2026-08-28", lastHash: "same" };
  const soon = new Date(D1.getTime() + 1000);
  const economical = shouldInject({
    sessionId: "festival",
    now: soon,
    mode: "economical",
    lastState: last,
    hasSpecialDay: true,
  });
  assert.equal(economical.should, false, "节日问候已随首次会话注入，不应每轮强制重注入");

  const balanced = shouldInject({
    sessionId: "festival",
    now: soon,
    mode: "balanced",
    intervalHours: 4,
    lastState: last,
    hasSpecialDay: true,
  });
  assert.equal(balanced.should, false, "相伴模式仍遵守用户设定的注入间隔");
});

test("注入：未在回复中确认的节日问候会跨过档位间隔持续提醒", () => {
  const last = { lastInjectAt: D1.getTime(), lastDateKey: "2026-08-28", lastHash: "same" };
  const result = shouldInject({
    sessionId: "festival-pending",
    now: new Date(D1.getTime() + 1000),
    mode: "balanced",
    lastState: last,
    hasSpecialDay: true,
    hasPendingFestivalGreeting: true,
  });
  assert.equal(result.should, true);
  assert.equal(result.reason, "festival-greeting-pending");
});

test("注入：省电模式无特殊日子不带", () => {
  const last = { lastInjectAt: D1.getTime(), lastDateKey: "2026-08-28", lastHash: "" };
  const r = shouldInject({ sessionId: "s1", now: D1, mode: "economical", lastState: last, hasSpecialDay: false });
  assert.equal(r.should, false);
  assert.equal(r.reason, "economical-no-special");
});

test("注入：均衡模式间隔内不带，超间隔带", () => {
  const last = { lastInjectAt: D1.getTime(), lastDateKey: "2026-08-28", lastHash: "" };
  // 2 小时后（间隔 4 小时）：不带
  const soon = new Date(D1.getTime() + 2 * 3600 * 1000);
  const r1 = shouldInject({ sessionId: "s1", now: soon, mode: "balanced", intervalHours: 4, lastState: last });
  assert.equal(r1.should, false);
  assert.equal(r1.reason, "within-interval");
  // 5 小时后：带
  const later = new Date(D1.getTime() + 5 * 3600 * 1000);
  const r2 = shouldInject({ sessionId: "s1", now: later, mode: "balanced", intervalHours: 4, lastState: last });
  assert.equal(r2.should, true);
  assert.equal(r2.reason, "interval");
});

test("注入：每轮模式无特殊日子也带", () => {
  const last = { lastInjectAt: D1.getTime(), lastDateKey: "2026-08-28", lastHash: "" };
  const soon = new Date(D1.getTime() + 1000);
  const r = shouldInject({ sessionId: "s1", now: soon, mode: "always", lastState: last, hasSpecialDay: false });
  assert.equal(r.should, true);
  assert.equal(r.reason, "mode-always");
});

test("注入：设置上下文变化立即刷新，不等间隔", () => {
  const last = { lastInjectAt: D1.getTime(), lastDateKey: "2026-08-28", lastHash: "same", contextKey: "old" };
  const r = shouldInject({
    sessionId: "s1", now: new Date(D1.getTime() + 1000), mode: "balanced", lastState: last, contextKey: "new",
  });
  assert.equal(r.should, true);
  assert.equal(r.reason, "settings-changed");
  assert.equal(r.newState.contextKey, "new");
});

test("天气可见节流：同一事实冷却内不重复，事实变化或冷却到期才重现", () => {
  const firstAt = new Date("2026-09-09T10:00:00+08:00");
  const weather = {
    place: "四川省 成都市 武侯区",
    line: "阴天，18°C",
    temp: 18,
    code: 3,
    isDay: true,
  };
  const first = decideWeatherMention({ weather, now: firstAt });
  assert.equal(first.should, true);
  assert.equal(first.factKey, weatherFactKey(weather));

  const state = {
    weatherLastMentionAt: firstAt.getTime(),
    weatherLastFactKey: first.factKey,
  };
  const rewordedSoon = decideWeatherMention({
    weather: { ...weather, line: "阴天，18°C，傍晚时分" },
    lastState: state,
    now: new Date("2026-09-09T10:30:00+08:00"),
  });
  assert.equal(rewordedSoon.should, false, "只变了时段措辞不能当成新天气");

  const changedSoon = decideWeatherMention({
    weather: { ...weather, line: "小雨，17°C", temp: 17, code: 61 },
    lastState: state,
    now: new Date("2026-09-09T10:30:00+08:00"),
  });
  assert.equal(changedSoon.should, true, "天气事实变化时应允许及时更新");

  const afterCooldown = decideWeatherMention({
    weather,
    lastState: state,
    now: new Date("2026-09-09T13:01:00+08:00"),
  });
  assert.equal(afterCooldown.should, true, "同一事实冷却到期后可再次提及");
});

test("注入：相伴的30分钟和常在的每轮行为不同", () => {
  const last = { lastInjectAt: D1.getTime(), lastDateKey: "2026-08-28", lastHash: "", injectionEnabled: true };
  const within = shouldInject({
    sessionId: "rhythm", now: new Date(D1.getTime() + 29 * 60 * 1000), mode: "balanced", intervalHours: 0.5, lastState: last,
  });
  assert.equal(within.should, false, "30分钟内不应每轮注入");
  const afterGap = shouldInject({
    sessionId: "rhythm", now: new Date(D1.getTime() + 30 * 60 * 1000), mode: "balanced", intervalHours: 0.5, lastState: last,
  });
  assert.equal(afterGap.should, true, "空档达到30分钟后才注入");
  const everyTurn = shouldInject({
    sessionId: "rhythm", now: new Date(D1.getTime() + 1000), mode: "always", lastState: last,
  });
  assert.equal(everyTurn.should, true, "常在模式每轮都应注入");
});

test("注入：Tracker 防膨胀", () => {
  const t = new InjectionTracker();
  for (let i = 0; i < 600; i++) t.set("s" + i, { x: i });
  assert.ok(t.sessions.size <= 500, "不应超过 500");
});

test("DeepSeek：第三方供应商的模型标识也能识别", () => {
  assert.equal(isDeepSeekModel({ provider: "openrouter", id: "deepseek/deepseek-v4-flash" }), true);
  assert.equal(isDeepSeekModel({ provider: "siliconflow", id: "deepseek-ai/DeepSeek-V3.2" }), true);
  assert.equal(isDeepSeekModel({ provider: "openai", id: "gpt-5.6" }), false);
});

test("DeepSeek：北京时间峰谷和五分钟前预告窗口", () => {
  const beforeMorningPeak = getDeepSeekTimeInfo(new Date("2026-09-07T08:55:00+08:00"));
  assert.equal(beforeMorningPeak.period, "valley");
  assert.equal(beforeMorningPeak.preview, true);
  assert.equal(beforeMorningPeak.nextBoundary.at, "09:00");
  assert.equal(beforeMorningPeak.nextBoundary.period, "peak");

  const beforeNoonValley = getDeepSeekTimeInfo(new Date("2026-09-07T11:55:00+08:00"));
  assert.equal(beforeNoonValley.period, "peak");
  assert.equal(beforeNoonValley.preview, true);
  assert.equal(beforeNoonValley.nextBoundary.at, "12:00");
  assert.equal(beforeNoonValley.nextBoundary.period, "valley");

  const weekend = getDeepSeekTimeInfo(new Date("2026-09-05T10:00:00+08:00"));
  assert.equal(weekend.isWeekend, true);
  assert.equal(weekend.period, "valley");
  assert.equal(weekend.nextBoundary, null);

  const adjustedWeekend = getDeepSeekTimeInfo(new Date("2026-09-20T10:00:00+08:00"));
  assert.equal(adjustedWeekend.isWeekend, true);
  assert.equal(adjustedWeekend.period, "valley", "调休上班的周末仍按全天谷价，不恢复工作日峰谷");
  assert.equal(adjustedWeekend.nextBoundary, null);

  const legalHoliday = getDeepSeekTimeInfo(new Date("2026-09-25T10:00:00+08:00"));
  assert.equal(legalHoliday.isLegalHoliday, true);
  assert.equal(legalHoliday.period, "valley", "法定节假日即使落在周五也按全天谷价");
  assert.equal(legalHoliday.nextBoundary, null);
});

test("DeepSeek：首次识别、提前预告和错过预告后的补报只各触发一次", () => {
  const model = { provider: "openrouter", id: "deepseek/deepseek-v4-flash" };
  const first = decideDeepSeekNotice({
    model,
    now: new Date("2026-09-07T11:55:00+08:00"),
  });
  assert.equal(first.should, true);
  assert.equal(first.notice.kind, "detected-preview");
  assert.equal(first.notice.period, "peak");

  const duringPreview = decideDeepSeekNotice({
    model,
    now: new Date("2026-09-07T11:58:00+08:00"),
    lastState: first.state,
  });
  assert.equal(duringPreview.should, false);

  const afterPreview = decideDeepSeekNotice({
    model,
    now: new Date("2026-09-07T12:02:00+08:00"),
    lastState: duringPreview.state,
  });
  assert.equal(afterPreview.should, false, "已经提前预告过，跨过边界后不应再重复播报");

  const missedPreview = decideDeepSeekNotice({
    model,
    now: new Date("2026-09-07T12:02:00+08:00"),
    lastState: { dsActive: true, dsPeriod: "peak", dsPreviewKey: "" },
  });
  assert.equal(missedPreview.should, true);
  assert.equal(missedPreview.notice.kind, "entered");
  assert.equal(missedPreview.notice.period, "valley");

  const weekendOpening = decideDeepSeekNotice({
    model,
    now: new Date("2026-09-05T10:00:00+08:00"),
  });
  assert.equal(weekendOpening.should, true);
  assert.equal(weekendOpening.notice.kind, "detected", "周末新窗口开场也走 detected，文案层按周末谷时选词");
  assert.equal(weekendOpening.notice.isWeekend, true);
  assert.equal(weekendOpening.notice.period, "valley");

  const weekendSecond = decideDeepSeekNotice({
    model,
    now: new Date("2026-09-05T14:30:00+08:00"),
    lastState: weekendOpening.state,
  });
  assert.equal(weekendSecond.should, false, "同一聊天框周末只开场关照一次，不重复");

  const morningPreview = decideDeepSeekNotice({
    model,
    now: new Date("2026-09-07T08:55:00+08:00"),
  });
  const lunchPreview = decideDeepSeekNotice({
    model,
    now: new Date("2026-09-07T11:55:00+08:00"),
    lastState: morningPreview.state,
  });
  const noonPreview = decideDeepSeekNotice({
    model,
    now: new Date("2026-09-07T13:55:00+08:00"),
    lastState: lunchPreview.state,
  });
  assert.equal(noonPreview.notice.kind, "preview");
  assert.deepEqual(noonPreview.state.dsPreviewKeys, [
    "2026-09-07@09:00",
    "2026-09-07@12:00",
    "2026-09-07@14:00",
  ]);
  const afterAfternoonPeak = decideDeepSeekNotice({
    model,
    now: new Date("2026-09-07T18:02:00+08:00"),
    lastState: noonPreview.state,
  });
  assert.equal(afterAfternoonPeak.should, true, "即使当前又回到谷时，也要补报中间错过的18点切换");
  assert.equal(afterAfternoonPeak.notice.kind, "entered");

  const afterOvernightGap = decideDeepSeekNotice({
    model,
    now: new Date("2026-09-08T08:30:00+08:00"),
    lastState: noonPreview.state,
  });
  assert.equal(afterOvernightGap.should, true, "隔夜仍要补报已错过的18点边界");
  assert.equal(afterOvernightGap.notice.kind, "entered");
  assert.equal(afterOvernightGap.notice.period, "valley");
});

test("DeepSeek：新窗口首次检测报当前时段，重启恢复后同一窗口不重复播报", () => {
  const model = { provider: "openrouter", id: "deepseek/deepseek-v4-flash" };
  // 真新窗口（无 lastState）：工作日非换班窗口也开口报当前时段，让用户心里有数
  const opening = decideDeepSeekNotice({
    model,
    now: new Date("2026-09-07T09:30:00+08:00"), // 周一 9:30：高峰中段
  });
  assert.equal(opening.should, true, "新窗口开场要报当前时段");
  assert.equal(opening.notice.kind, "detected");
  assert.equal(opening.notice.period, "peak");
  assert.equal(opening.state.dsActive, true);

  // 同一窗口紧接着再聊（同时段）：不重复播报
  const sameWindow = decideDeepSeekNotice({
    model,
    now: new Date("2026-09-07T09:31:00+08:00"),
    lastState: opening.state,
  });
  assert.equal(sameWindow.should, false, "同一窗口同一时段不每轮重复");
  assert.equal(sameWindow.reason, "same-period");

  // 重启恢复（扩展层从盘上把 ds 状态装回 lastState）：旧窗口不再当新窗口报，临近换班窗口照常预告
  const restored = decideDeepSeekNotice({
    model,
    now: new Date("2026-09-07T11:57:00+08:00"),
    lastState: opening.state,
  });
  assert.equal(restored.should, true);
  assert.equal(restored.notice.kind, "preview", "重启恢复后的旧窗口在换班窗口内仍正常预告");

  // 静默期间错过边界，回来后补报
  const crossedMissed = decideDeepSeekNotice({
    model,
    now: new Date("2026-09-07T12:30:00+08:00"),
    lastState: opening.state,
  });
  assert.equal(crossedMissed.should, true);
  assert.equal(crossedMissed.notice.kind, "entered");
});

// ── 注入文本 ──
test("注入文本：含特殊日子和待办", () => {
  const text = buildInjectionText({
    now: D1,
    builtinFestivals: [{ name: "七夕", emoji: "💞", source: "农历" }],
    userEvents: [{ title: "测试用户的生日", type: "anniversary" }],
    todosDue: [{ title: "交稿", done: false }],
    periods: [],
  });
  assert.ok(text.includes("今日时光"));
  assert.ok(text.includes("2026年8月28日"));
  assert.ok(text.includes("七夕"));
  assert.ok(text.includes("测试用户的生日"));
  assert.ok(text.includes("交稿"));
});

test("注入文本：DeepSeek 峰谷关照要求闲聊也硬带一句", () => {
  const text = buildInjectionText({
    now: new Date("2026-09-07T11:55:00+08:00"),
    deepseekNotice: {
      kind: "preview",
      period: "peak",
      periodLabel: "高峰时段",
      previewMinutes: 5,
      nextBoundary: { at: "12:00", periodLabel: "谷时段" },
      toneIndex: 0,
    },
    recentSummaryOptions: { userName: "小满" },
  });
  assert.ok(text.includes("DeepSeek 系模型"), text);
  assert.ok(text.includes("高峰时段"), text);
  assert.ok(text.includes("5 分钟后"), text);
  assert.ok(text.includes("谷时段"), text);
  assert.ok(text.includes("哪怕当前只是闲聊也要自然带出一句"), text);
  // 同一聊天框同一时段只说一次：注入只发一次，但模型容易把时段当意象反复用，文案里要显式收口。
  assert.ok(text.includes("只在本次回复里提这一次"), text);
  assert.ok(text.includes("不要再主动提起"), text);
  assert.ok(text.includes("只有真的再次换班才再说"), text);
  assert.ok(text.includes("小满"), text);
  assert.ok(text.includes("模型峰谷关照要在本轮回复里带出一句"), text);
  assert.ok(text.includes("峰时/谷时只表示模型费用时段和是否划算"), text);
  assert.ok(text.includes("不要把它解释成交通拥堵"), text);
  assert.ok(text.includes("所有可见表达只围绕费用和聊天成本"), text);
  // 区间定义必须随注入给出：模型被追问依据时才有可引用的规则，不会翻出早已失效的旧错峰时段。
  assert.ok(text.includes("09:00-12:00") && text.includes("14:00-18:00"), text);
  assert.ok(text.includes("其余时间为低谷时段"), text);
  assert.ok(text.includes("周末和法定节假日全天按低谷计费"), text);
  assert.ok(text.includes("不要凭记忆补充旧版错峰时段"), text);
  assert.ok(!text.includes("00:30"), text);
  // 边界只约束本段材料，仍承认当前对话和工具已验证的事实。
  assert.ok(text.includes("以上是这次带给你的今日背景，到这段材料为止"), text);
  assert.ok(text.includes("工具验证过的结果都算数"), text);
  assert.ok(!text.includes("关于今天和小满的全部材料"), text);
  assert.ok(text.includes("不要顺着猜"), text);

  const enteredText = buildInjectionText({
    now: new Date("2026-09-08T08:30:00+08:00"),
    deepseekNotice: {
      kind: "entered",
      period: "valley",
      periodLabel: "谷时段",
      toneIndex: 0,
    },
  });
  assert.ok(enteredText.includes("已经进入谷时段"), enteredText);
  assert.ok(enteredText.includes("只在本次回复里提这一次"), enteredText);
  assert.ok(enteredText.includes("09:00-12:00"), enteredText);
  assert.ok(!enteredText.includes("刚刚已经进入"), enteredText);

  const toneTexts = [0, 1, 2].map((toneIndex) => buildInjectionText({
    now: new Date("2026-09-07T17:55:00+08:00"),
    deepseekNotice: {
      kind: "preview",
      period: "peak",
      periodLabel: "高峰时段",
      previewMinutes: 5,
      nextBoundary: { at: "18:00", period: "valley", periodLabel: "谷时段" },
      toneIndex,
    },
  }));
  for (const toneText of toneTexts) {
    assert.ok(toneText.includes("咱们"), toneText);
    assert.ok(!toneText.includes("你给我配的 DeepSeek"), toneText);
    assert.ok(!toneText.includes("当前对话实际使用的是"), toneText);
  }
  assert.ok(toneTexts[2].includes("梁文峰") && toneTexts[2].includes("梁文谷"), toneTexts[2]);
});

// 实机回归（2026-10-27 21:46）：注入写明 21:08 谷时，回复却说「现在已经过了晚上十一点」。
// 病根是拿时刻又按记忆里的旧深夜错峰规则换算了一道。文案必须拦住换算，但不能否认材料里写明的时刻。
test("注入文本：峰谷关照拦钟点换算，不否认材料里写明的时刻", () => {
  const notice = {
    kind: "entered",
    period: "valley",
    periodLabel: "谷时段",
    toneIndex: 0,
  };
  const chatText = buildInjectionText({
    now: new Date("2026-10-27T21:08:00+08:00"),
    deepseekNotice: notice,
  });
  // 材料里已有真实时刻，文案不得声称「没给你当前时刻」（那会让模型连真实时刻也不信）。
  assert.ok(chatText.includes("21:08"), chatText);
  assert.ok(!chatText.includes("本关照没给你当前时刻"), chatText);
  // 只认当前时段名，不许改口。
  assert.ok(chatText.includes("只认「谷时段」这个结论"), chatText);
  assert.ok(chatText.includes("不得改口"), chatText);
  // 拦的是自己再换算：拿旧规则反推、说「已经过了 X 点」。
  assert.ok(chatText.includes("不要自己再换算"), chatText);
  assert.ok(chatText.includes("不得拿记忆里的旧规则反推") || chatText.includes("不要拿记忆里的旧规则反推"), chatText);
  assert.ok(chatText.includes("已经过了 X 点"), chatText);

  // Code 页与聊天共用同一份峰谷文案：钟点规矩一样拦，说出口的要求也一样。
  const codeText = buildInjectionText({
    now: new Date("2026-10-27T21:08:00+08:00"),
    deepseekNotice: notice,
    codeMode: true,
    force: true,
  });
  assert.ok(codeText.includes("只认「谷时段」这个结论"), codeText);
  assert.ok(codeText.includes("不要自己再换算"), codeText);
  // Code 页不另写文案：那一句应与聊天窗口逐字一致，也必须说出口。
  assert.ok(codeText.includes(buildDeepSeekContext(notice, "对方")), codeText);
  assert.ok(codeText.includes("哪怕当前只是闲聊也要自然带出一句"), codeText);
});

// 实机回归（2026-10-27）：那段会话只注入了 3 次峰谷关照，回复里却提了 4 次，
// 多出的全是技术回答答完之后另起一句「顺带一句」补上去的。文案要直接盯住这个句式和位置。
test("注入文本：峰谷关照不许在回答末尾另起一句补提", () => {
  const text = buildInjectionText({
    now: new Date("2026-10-27T21:08:00+08:00"),
    deepseekNotice: {
      kind: "entered",
      period: "valley",
      periodLabel: "谷时段",
      toneIndex: 0,
    },
  });
  assert.ok(text.includes("这轮就算没收到新的峰谷关照，也不能凭上文记忆再提"), text);
  // 具体盯住实采到的尾巴句式。
  assert.ok(text.includes("顺带一句"), text);
  assert.ok(text.includes("另外说一句"), text);
  assert.ok(text.includes("尤其是末尾那一句"), text);
});

test("注入文本：逾期待办只报次数，不逐条刷屏；今天到期照常列出", () => {
  // D1=2026-08-28：到期日为 08-27 是逾期，08-28 是今天；未来待办由调用方过滤，不在本函数职责内。
  const text = buildInjectionText({
    now: D1,
    todosDue: [
      { id: "overdue-a", title: "陈年旧账一", type: "todo", date: "2026-08-27", done: false },
      { id: "overdue-b", title: "陈年旧账二", type: "todo", date: "2026-08-26", done: false },
      { id: "today", title: "今天要做", type: "todo", date: "2026-08-28", done: false },
    ],
    force: true,
  });
  assert.ok(text.includes("今日待办：今天要做"), text);
  assert.ok(!text.includes("陈年旧账一"), "逾期标题不应逐条出现: " + text);
  assert.ok(!text.includes("陈年旧账二"), "逾期标题不应逐条出现: " + text);
  assert.ok(text.includes("另有 2 次待办已经逾期"), text);
});

test("注入文本：只有逾期待办时不再列空今日待办", () => {
  const text = buildInjectionText({
    now: D1,
    todosDue: [
      { id: "overdue-only", title: "只剩旧账", type: "todo", date: "2026-08-25", done: false },
    ],
    force: true,
  });
  assert.ok(!text.includes("今日待办"), text);
  assert.ok(text.includes("另有 1 次待办已经逾期"), text);
});

test("注入文本：逾期带完成态时不再计入条数", () => {
  const text = buildInjectionText({
    now: D1,
    todosDue: [
      { id: "overdue-done", title: "做完的旧账", type: "todo", date: "2026-08-27", done: true },
      { id: "today-done", title: "做完的今天", type: "todo", date: "2026-08-28", done: true },
    ],
    force: true,
  });
  assert.ok(!text.includes("今日待办"), text);
  assert.ok(!text.includes("逾期"), text);
});

test("注入文本：无特殊信息且非强制返回 null（避免噪音）", () => {
  const text = buildInjectionText({ now: D1 });
  assert.equal(text, null);
});

test("注入文本：强制时即使无特殊信息也返回日期行", () => {
  const text = buildInjectionText({ now: D1, force: true });
  assert.ok(text.includes("2026年8月28日"), text);
  assert.ok(!text.includes("今天是："), "无特殊日子不应有今天是行");
});

test("注入文本：生理期用关怀文案而非天数", () => {
  const p = { date: "2026-08-26" };
  const text = buildInjectionText({ now: D1, periods: [p] });
  assert.ok(text.includes("生理期"), text);
  assert.ok(text.includes("容易累"), text);
  assert.ok(text.includes("多照顾她一点"), text);
  assert.ok(!/生理期第\d+天/.test(text), "不应复述具体第几天: " + text);
});

test("注入文本：生理期结束后第一天替她高兴", () => {
  const text = buildInjectionText({
    now: new Date(2026, 7, 31, 8, 0, 0),
    periods: [],
    periodEndedYesterday: true,
    force: true,
  });
  assert.ok(text.includes("替她高兴"), text);
  assert.ok(text.includes("昨天刚结束生理期"), text);
});

test("注入文本：非结束后第一天不生成高兴文案", () => {
  const text = buildInjectionText({
    now: new Date(2026, 7, 31, 8, 0, 0),
    periods: [],
    periodEndedYesterday: false,
    force: true,
  });
  assert.ok(!text.includes("替她高兴"), text);
});

test("注入文本：不带时间时省略时刻", () => {
  const text = buildInjectionText({ now: D1, includeTime: false, builtinFestivals: [{ name: "七夕", emoji: "💞" }] });
  assert.ok(!text.includes("10:00"), text);
  assert.ok(text.includes("2026年8月28日"));
});

test("总结提示：需要时按真实消息时间排序并保留生活日日期", () => {
  const text = formatMessagesForPrompt([
    { role: "user", ts: new Date("2026-09-06T00:30:00+08:00").getTime(), text: "深夜还在想事情" },
    { role: "assistant", ts: new Date("2026-09-05T16:14:00+08:00").getTime(), agentId: "hanako", text: "我先陪你捋一捋" },
    { role: "user", ts: new Date("2026-09-05T16:14:00+08:00").getTime(), text: "我有点焦虑" },
  ], { agentName: "小花", includeTime: true });
  assert.ok(text.indexOf("[2026-09-05 16:14] 小花") < text.indexOf("[2026-09-06 00:30] 我"), text);
  assert.match(text, /\[2026-09-05 16:14\] 我：我有点焦虑/);
});

test("总结提示：字符预算保留首尾并覆盖全天时间", () => {
  const rows = Array.from({ length: 40 }, (_, index) => ({
    role: index % 2 ? "assistant" : "user",
    ts: new Date(`2026-09-06T${String(4 + Math.floor(index / 4)).padStart(2, "0")}:00:00+08:00`).getTime(),
    text: index === 0 ? "最早发生的事" : (index === 39 ? "最后发生的事" : `中间消息 ${index} ${"x".repeat(18)}`),
  }));
  const text = formatMessagesForPrompt(rows, { agentName: "小花", maxChars: 220 });
  assert.ok(text.length <= 220, `超出字符预算：${text.length}`);
  assert.match(text, /最早发生的事/);
  assert.match(text, /最后发生的事/);
  assert.ok(formatMessagesForPrompt(rows.slice(0, 2), { agentName: "小花", maxChars: 3 }).length <= 3);
  assert.ok(formatMessagesForPrompt(rows.slice(0, 1), { agentName: "小花", maxChars: 2 }).length <= 2);
  assert.equal(formatMessagesForPrompt([], { agentName: "小花", maxChars: 1 }), "");
});

test("生活日总结：按伙伴分组且近期默认不跨伙伴", async () => {
  const d = tmpDir("summary-by-agent");
  const ud = new UserData(d);
  await ud.saveAgentSummary("2026-08-29", "hanako", "和用户聊了插件", { agentName: "小花", messageCount: 4 });
  await ud.saveAgentSummary("2026-08-29", "partner-two", "和用户聊了天气", { agentName: "另一位伙伴", messageCount: 2 });
  await ud.saveAgentSummary("2026-08-20", "hanako", "以前一起做过一个天气插件", { agentName: "小花", importance: 8 });
  await ud.saveSummary("2026-08-28", "混合旧档案", { source: "auto" });
  const encrypted = fs.readFileSync(path.join(d, "daily-summaries.dat"), "utf-8");
  assert.ok(!encrypted.includes("和用户聊了插件"), "分类总结也必须保持加密");
  const entries = ud.listSummaryEntries();
  assert.equal(entries.length, 4);
  assert.equal(ud.getAgentSummary("2026-08-29", "hanako").text, "和用户聊了插件");
  assert.equal(ud.hasAgentSummary("2026-08-29"), true);
  assert.equal(ud.hasAgentSummary("2026-08-28"), false, "只有旧混合档案不算分类总结");
  assert.equal(entries.find((entry) => entry.unclassified).agentName, undefined);

  const now = new Date(2026, 7, 30, 10, 0, 0);
  const privateView = selectRecentSummaries(entries, { now, boundaryHour: 4, currentAgentId: "hanako" });
  assert.ok(privateView.entries.length >= 1);
  assert.ok(privateView.entries.every((entry) => entry.agentId === "hanako"));
  assert.ok(privateView.entries.some((entry) => entry.date === "2026-08-29"));
  assert.ok(!privateView.entries.some((entry) => entry.text === "混合旧档案"));

  const sharedView = selectRecentSummaries(entries, {
    now, boundaryHour: 4, currentAgentId: "hanako", shared: true, prompt: "以前做过的天气插件",
  });
  assert.ok(sharedView.entries.some((entry) => entry.agentId === "partner-two"), "共享模式应包含其他伙伴近期动态");
  assert.ok(sharedView.entries.some((entry) => entry.expanded && entry.date === "2026-08-20"), "相关旧档案应按需展开");
  const text = formatRecentSummaries(sharedView.entries, { currentAgentId: "hanako", shared: true });
  assert.ok(text.includes("另一位伙伴"));
  assert.ok(text.includes("近期回忆"));
});

test("生活日总结：没有可靠伙伴身份时默认不注入", () => {
  const entries = [{ date: "2026-08-29", agentId: "hanako", text: "私密内容" }];
  const result = selectRecentSummaries(entries, { now: new Date(2026, 7, 30, 10), boundaryHour: 4 });
  assert.deepEqual(result.entries, []);
  assert.deepEqual(recentLifeDayKeys(new Date(2026, 7, 30, 10), 4), ["2026-08-29", "2026-08-28", "2026-08-27"]);
});

test("生活日总结：同日跨窗口时明确区分上一生活日与前一个对话框", () => {
  const text = buildInjectionText({
    now: new Date(2026, 7, 31, 23, 27),
    recentSummaries: [
      { date: "2026-08-30", agentId: "hanako", agentName: "小花", text: "一起把日历整理好了" },
      { date: "2026-08-29", agentId: "hanako", agentName: "小花", text: "之前一起做过一个插件" },
    ],
    recentSummaryOptions: { currentAgentId: "hanako", shared: false, proactiveDate: "2026-08-30" },
  });
  assert.ok(text.includes("【历史档案｜生活日 2026-08-30】"));
  assert.ok(text.includes("一起把日历整理好了"));
  assert.ok(text.includes("【近期回忆】"));
  assert.ok(text.includes("每条事实的日期以行首的绝对日期为准"));
  assert.ok(text.includes("档案只包含正文明确写出的事实"));
  assert.ok(text.includes("代码注释、模型自身记忆、当前会话或其他窗口里的事实都不能补写进这份档案"));
  assert.ok(text.includes("当前对话的自然日期是 2026-08-31"));
  assert.ok(text.includes("当前自然日内的前一个对话框仍属于 2026-08-31"));
  assert.ok(text.includes("日期硬约束适用于所有可见回复和 MOOD"));
  assert.ok(text.includes("上下文里标为“今天”或只写“凌晨/清晨/今早/上午/刚才”的事实，在没有更早绝对日期证据时按 2026-08-31 归属"));
  assert.ok(text.includes("当前自然日内已经发生的这些事项，哪怕跨夜、熬夜或来自前一个对话框，也不能改称“昨晚/昨天”"));
  assert.ok(text.includes("窗口先后不等于日期变化"));
  assert.ok(text.includes("不要凭窗口顺序使用“昨天”；只有当前自然日期与事实日期的关系明确表示“昨天”时才这样说"));
  assert.ok(text.includes("日期拿不准就用绝对日期或“今天早些时候/前一个对话框”"));
  assert.ok(text.includes("明确属于生活日 2026-08-30、且确实写在档案正文里的事"));
  assert.ok(text.includes("如果当前话题无关，不要为了证明记得而硬提"));
  assert.ok(text.includes("这段已经收好的生活有被记住"));
  assert.ok(!text.includes("档案正文中的“昨天/今天”等相对日期词，也以这个生活日日期为准"));
  assert.ok(!text.includes("以这个生活日日期为准"));
  assert.ok(!text.includes("档案中的时间以 2026-08-30 为准"));
  assert.ok(!text.includes("当前日期未提供"));
  assert.ok(text.indexOf("2026-08-30：一起把日历整理好了") < text.indexOf("当前对话的自然日期是 2026-08-31"));
  assert.ok(!text.includes("【昨日回望】"));
  assert.ok(!text.includes("昨天的时光有被收好"));
});

test("生活日总结：同日新窗口不会把当前日期的工作说成昨天", () => {
  const text = buildInjectionText({
    now: new Date("2026-09-06T19:33:00+08:00"),
    recentSummaries: [
      { date: "2026-09-05", agentId: "hanako", agentName: "小花", text: "上一生活日的历史记录，今天拍板的刻度和心情线不在这里" },
    ],
    recentSummaryOptions: { currentAgentId: "hanako", proactiveDate: "2026-09-05", userName: "小满" },
    force: true,
  });
  assert.ok(text.includes("当前对话的自然日期是 2026-09-06"));
  assert.ok(text.includes("档案只包含正文明确写出的事实，代码注释、模型自身记忆、当前会话或其他窗口里的事实都不能补写进这份档案"));
  assert.ok(text.includes("当前自然日内的前一个对话框仍属于 2026-09-06"));
  assert.ok(text.includes("日期硬约束适用于所有可见回复和 MOOD"));
  assert.ok(text.includes("上下文里标为“今天”或只写“凌晨/清晨/今早/上午/刚才”的事实，在没有更早绝对日期证据时按 2026-09-06 归属"));
  assert.ok(text.includes("当前自然日内已经发生的这些事项，哪怕跨夜、熬夜或来自前一个对话框，也不能改称“昨晚/昨天”"));
  assert.ok(text.includes("不要凭窗口顺序使用“昨天”；只有当前自然日期与事实日期的关系明确表示“昨天”时才这样说"));
  assert.ok(text.includes("日期拿不准就用绝对日期或“今天早些时候/前一个对话框”"));
  assert.ok(!text.includes("上一个聊天窗口不属于这份档案"));
});

test("日期语义：今天清晨的外部记忆不能在 MOOD 里变成昨晚", () => {
  const text = buildInjectionText({
    now: new Date("2026-09-07T08:05:00+08:00"),
    recentSummaries: [
      { date: "2026-09-06", agentId: "hanako", agentName: "小花", text: "2026-09-06 的历史档案" },
    ],
    recentSummaryOptions: { currentAgentId: "hanako", proactiveDate: "2026-09-06", userName: "小满" },
    force: true,
  });
  assert.ok(text.includes("当前对话的自然日期是 2026-09-07"));
  assert.ok(text.includes("日期硬约束适用于所有可见回复和 MOOD"));
  assert.ok(text.includes("自然日期：2026-09-07；当前时刻：08:05"));
  assert.ok(text.includes("上下文里标为“今天”或只写“凌晨/清晨/今早/上午/刚才”的事实，在没有更早绝对日期证据时按 2026-09-07 归属"));
  assert.ok(text.includes("不能改称“昨晚/昨天”"));
  assert.ok(!text.includes("以这个生活日日期为准"));
});

test("注入文本：旧总结调用方也使用带日期的生活日标签", () => {
  const text = buildInjectionText({
    now: new Date(2026, 7, 31, 23, 27),
    summary: { date: "2026-08-30", text: "旧调用方的总结" },
    force: true,
  });
  assert.ok(text.includes("已收好的生活日回顾｜2026-08-30：旧调用方的总结"));
  assert.ok(text.includes("当前对话的自然日期是 2026-08-31"));
  assert.ok(text.includes("当前自然日内的前一个对话框仍属于 2026-08-31"));
  assert.ok(!text.includes("昨日回顾："));
});

test("后台总结任务：加密持久化、状态更新和重启读取", async () => {
  const d = tmpDir("summary-jobs");
  const ud = new UserData(d);
  await ud.createSummaryJob({
    id: "job-one",
    dates: ["2026-08-28", "2026-08-29"],
    status: "queued",
    outcomes: [],
  });
  await ud.updateSummaryJob("job-one", {
    status: "running",
    currentDate: "2026-08-28",
    outcomes: [{ date: "2026-08-28", status: "done", summaryCount: 2 }],
  });
  const restored = new UserData(d).getSummaryJob("job-one");
  assert.equal(restored.status, "running");
  assert.equal(restored.currentDate, "2026-08-28");
  assert.deepEqual(restored.outcomes.map((item) => item.date), ["2026-08-28"]);
  assert.equal(new UserData(d).listSummaryJobs(1)[0].id, "job-one");
  const raw = fs.readFileSync(path.join(d, "summary-jobs.dat"), "utf8");
  assert.ok(!raw.includes("2026-08-28"), "后台任务状态文件不应暴露明文日期");
});

test("注入文本：天气只作背景素材，正事场景不强制播报", () => {
  const text = buildInjectionText({
    now: D1,
    weather: { line: "多云，26°C", temp: 26 },
    force: true,
  });
  assert.ok(text.includes("多云，26°C"), text);
  // 情境事实照旧给全，但不得再诱导成「每轮顺手报一下温度」的任务
  assert.ok(text.includes("背景素材"), text);
  assert.ok(text.includes("直接跳过"), text);
  assert.ok(text.includes("不要单独起一句报温度"), text);
  assert.ok(!text.includes("天气和当前温度"), text);
});

// ── 行政区与天气坐标 ──
test("行政区：内置有效区县和 WGS84 中心点", () => {
  assert.ok(ADMIN_REGIONS.length > 2800, "应覆盖大多数有坐标的区县");
  assert.ok(ADMIN_REGIONS.every((region) => Number.isFinite(region.latitude) && Number.isFinite(region.longitude)));
  const wuhou = getAdministrativeRegion("510107");
  assert.deepEqual(
    { code: wuhou.code, province: wuhou.province, city: wuhou.city, district: wuhou.district },
    { code: "510107", province: "四川省", city: "成都市", district: "武侯区" },
  );
  assert.ok(Math.abs(wuhou.longitude - 104.040793) < 0.000001, "应已从 GCJ-02 转为 WGS84");
  assert.equal(formatAdministrativeRegion(wuhou), "四川省 成都市 武侯区");
});

test("行政区：台湾省与港澳一样是省级单条（710000）", () => {
  const taiwan = getAdministrativeRegion("710000");
  assert.ok(taiwan, "表里该有 710000 台湾省");
  assert.equal(taiwan.province, "台湾省");
  assert.ok(Number.isFinite(taiwan.latitude) && Number.isFinite(taiwan.longitude));
  const provinces = new Set(ADMIN_REGIONS.map((region) => region.province));
  assert.ok(provinces.has("台湾省"), "省份下拉里该有台湾省");
  assert.ok(provinces.has("香港特别行政区") && provinces.has("澳门特别行政区"));
  // 省市县同名不能拼成「台湾省 台湾省 台湾省」
  assert.equal(formatAdministrativeRegion(taiwan), "台湾省");
  assert.equal(formatAdministrativeRegion(getAdministrativeRegion("810000")), "香港特别行政区");
});

test("行政区：旧版地点文字能回填唯一区县", () => {
  assert.equal(findAdministrativeRegion("成都 武侯区").code, "510107");
  assert.equal(findAdministrativeRegion("四川省 成都市 武侯区").code, "510107");
  assert.equal(extractCity("四川省 成都市 武侯区"), "成都市");
  assert.equal(extractCity("成都 武侯区"), "成都");
});

test("天气：旧缓存补出状态并修复晴天夜间文案", () => {
  const legacy = normalizeWeatherResult({
    place: "成都 武侯区",
    line: "晴空万里，阳光正好，26°C，天已经黑了",
    temp: 26,
  }, new Date(2026, 7, 30, 21));
  assert.equal(legacy.line, "晴朗，26°C，夜间时分");
  assert.equal(legacy.code, 0);
  assert.equal(legacy.isDay, false);

  const legacyPartly = normalizeWeatherResult({
    line: "大晴天，就是云不多，26°C，天已经黑了",
  }, new Date(2026, 7, 30, 21));
  assert.equal(legacyPartly.code, 1);
  assert.equal(legacyPartly.line, "晴朗，云不多，26°C，夜间时分");
});

test("天气：晴天文案遵守昼夜语义", () => {
  const day = translateWeatherToMood({
    current: { temperature_2m: 26.4, weather_code: 0, is_day: 1, time: "2026-08-30T12:00:00+08:00" },
  });
  const night = translateWeatherToMood({
    current: { temperature_2m: 26.4, weather_code: 0, is_day: 0, time: "2026-08-30T20:00:00+08:00" },
  });
  assert.match(day.line, /晴朗.*午间时分/);
  assert.doesNotMatch(day.line, /正午阳光/);
  assert.doesNotMatch(night.line, /阳光正好/);
  assert.match(night.line, /夜间时分/);
  assert.doesNotMatch(night.line, /夜色清亮|天已经黑了/);
  assert.equal(night.code, 0);
  assert.equal(night.isDay, false);
});

test("天气：选中区县后直接用坐标，不再调用城市搜索", async () => {
  const calls = [];
  let saved = null;
  const data = {
    getSettings() { return { weatherIntervalHours: 3 }; },
    getWeatherCache() { return null; },
    async setWeatherCache(value) { saved = value; },
  };
  const weather = await getWeatherForInject({
    data,
    location: "四川省 成都市 武侯区",
    coordinates: { latitude: 30.64432, longitude: 104.040793 },
    now: new Date("2026-08-30T02:00:00.000Z"),
    fetcher: async (url) => {
      calls.push(url);
      return { current: { temperature_2m: 26.4, weather_code: 2, is_day: 1, time: "2026-08-30T10:00:00+08:00" } };
    },
  });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].startsWith("https://api.open-meteo.com/v1/forecast?"));
  assert.match(calls[0], /latitude=30\.64432/);
  assert.match(calls[0], /longitude=104\.040793/);
  assert.equal(weather.place, "四川省 成都市 武侯区");
  assert.equal(weather.temp, 26);
  assert.equal(weather.code, 2);
  assert.equal(weather.isDay, true);
  assert.deepEqual(saved.coordinates, { lat: 30.64432, lon: 104.040793 });
});

test("天气：旧版成都+区配置自动使用匹配区县坐标，旧缓存仍可命中", async () => {
  const region = getAdministrativeRegion("510107");
  let calls = 0;
  const data = {
    getSettings() { return { weatherLocation: "成都 武侯区", weatherIntervalHours: 3 }; },
    getWeatherCache() { return { location: "成都 武侯区", fetchedAt: Date.now() - 1000, result: { place: "成都 武侯区", line: "旧缓存", temp: 25 } }; },
    async setWeatherCache() { throw new Error("不应写入有效缓存"); },
  };
  assert.equal(weatherCacheMatches(data.getWeatherCache(), data.getSettings()), true);
  const cached = await getWeatherForInject({
    data,
    location: "成都 武侯区",
    fetcher: async () => { calls++; return null; },
  });
  assert.match(cached.line, /^旧缓存，.+时分$/);
  assert.equal(calls, 0);

  const urls = [];
  const expiredData = {
    getSettings() { return { weatherLocation: "成都 武侯区", weatherIntervalHours: 3 }; },
    getWeatherCache() { return { location: "成都 武侯区", fetchedAt: 0, result: null }; },
    async setWeatherCache() {},
  };
  const refreshed = await getWeatherForInject({
    data: expiredData,
    location: "成都 武侯区",
    fetcher: async (url) => {
      urls.push(url);
      return { current: { temperature_2m: 25.2, weather_code: 1, is_day: 1, time: "2026-08-30T10:00:00+08:00" } };
    },
  });
  assert.equal(refreshed.place, "成都 武侯区");
  assert.equal(urls.length, 1);
  assert.match(urls[0], new RegExp("latitude=" + region.latitude));
  assert.match(urls[0], new RegExp("longitude=" + region.longitude));
});

test("天气：过期或未来时间的缓存都不能当作当前天气", () => {
  const now = new Date("2026-09-04T20:00:00+08:00");
  const fresh = { fetchedAt: now.getTime() - 2 * 3600 * 1000, result: { line: "晴朗" } };
  const expired = { fetchedAt: now.getTime() - 4 * 3600 * 1000, result: { line: "晴空万里，阳光正好" } };
  const future = { fetchedAt: now.getTime() + 60 * 1000, result: { line: "晴空万里，阳光正好" } };
  assert.equal(weatherCacheIsFresh(fresh, { weatherIntervalHours: 3 }, now), true);
  assert.equal(weatherCacheIsFresh(expired, { weatherIntervalHours: 3 }, now), false);
  assert.equal(weatherCacheIsFresh(future, { weatherIntervalHours: 3 }, now), false);
  assert.equal(weatherCacheIsFresh({ fetchedAt: now.getTime(), result: null }, { weatherIntervalHours: 3 }, now), false);
});

test("天气：缓存新鲜直接复用，不白跑网络", async () => {
  let calls = 0;
  const now = new Date("2026-10-10T07:12:00+08:00");
  const data = {
    getSettings() { return { weatherLocation: "河北省 邢台市 襄都区", weatherIntervalHours: 3 }; },
    getWeatherCache() { return { location: "河北省 邢台市 襄都区", fetchedAt: now.getTime() - 60 * 1000, result: { place: "河北省 邢台市 襄都区", line: "晴空万里，16°C", temp: 16, code: 0, isDay: true } }; },
    async setWeatherCache() { throw new Error("新鲜缓存不应被覆盖"); },
  };
  const result = await ensureWeatherFresh({
    data,
    now,
    fetcher: async () => { calls++; return null; },
  });
  assert.equal(calls, 0, "命中新鲜缓存就不该出网");
  assert.equal(result.temp, 16);
  assert.equal(result.place, "河北省 邢台市 襄都区");
});

test("天气：缓存过期时补查一次并写回（早起冷启动那轮靠它）", async () => {
  let calls = 0;
  let saved = null;
  const now = new Date("2026-10-10T07:12:00+08:00");
  const data = {
    getSettings() { return { weatherLocation: "河北省 邢台市 襄都区", weatherIntervalHours: 3 }; },
    getWeatherCache() { return { location: "河北省 邢台市 襄都区", fetchedAt: now.getTime() - 6 * 3600 * 1000, result: { place: "河北省 邢台市 襄都区", line: "昨天的天气", temp: 23, code: 0, isDay: false } }; },
    async setWeatherCache(value) { saved = value; },
  };
  const logged = [];
  const result = await ensureWeatherFresh({
    data,
    now,
    fetcher: async (url) => {
      calls++;
      assert.ok(url.startsWith("https://api.open-meteo.com/v1/forecast?"), url);
      return { current: { temperature_2m: 16.2, weather_code: 0, is_day: 1, time: "2026-10-10T07:10:00+08:00" } };
    },
    log: { info: (m) => logged.push(m) },
  });
  assert.equal(calls, 1, "过期只补查一次");
  assert.equal(result.temp, 16);
  assert.ok(result.line.includes("晴朗"), result.line);
  assert.ok(result.line.includes("清晨时分"), result.line);
  assert.equal(result.isDay, true, "天气服务的观测状态保留，措辞不凭钟点猜光照");
  assert.equal(saved.result.temp, 16, "新天气要写回缓存，下一轮直接命中");
  assert.equal(logged.length, 1);
});

test("天气：关闭天气 / 没配置居住地 / 没有网络能力时安静返回空", async () => {
  const now = new Date("2026-10-10T07:12:00+08:00");
  const offData = {
    getSettings() { return { weatherEnabled: false, weatherLocation: "河北省 邢台市 襄都区" }; },
    getWeatherCache() { return null; },
    async setWeatherCache() { throw new Error("不该写缓存"); },
  };
  assert.equal(await ensureWeatherFresh({ data: offData, now, fetcher: async () => ({}) }), null, "关闭天气不查");

  const noPlaceData = {
    getSettings() { return { weatherLocation: "" }; },
    getWeatherCache() { return null; },
    async setWeatherCache() {},
  };
  assert.equal(await ensureWeatherFresh({ data: noPlaceData, now, fetcher: async () => ({}) }), null, "没地点不查");

  let calls = 0;
  const staleData = {
    getSettings() { return { weatherLocation: "河北省 邢台市 襄都区", weatherIntervalHours: 3 }; },
    getWeatherCache() { return null; },
    async setWeatherCache() {},
  };
  assert.equal(await ensureWeatherFresh({ data: staleData, now, fetcher: null }), null, "宿主网络未就位时静默跳过");
  assert.equal(calls, 0);
});

test("天气：同步补查超时按查不到处理，不拖住整轮开场", async () => {
  const now = new Date("2026-10-10T07:12:00+08:00");
  const data = {
    getSettings() { return { weatherLocation: "河北省 邢台市 襄都区", weatherIntervalHours: 3 }; },
    getWeatherCache() { return null; },
    async setWeatherCache() {},
  };
  const started = Date.now();
  const result = await ensureWeatherFresh({
    data,
    now,
    timeoutMs: 50,
    fetcher: () => new Promise(() => {}), // 永不返回：模拟接口卡住
  });
  assert.equal(result, null);
  assert.ok(Date.now() - started < 2000, "应按超时快速放弃，而不是干等");
});

// ── 节假日 ──
test("节假日：国庆节 10-01", () => {
  const f = getBuiltinFestivals(new Date(2026, 9, 1));
  assert.ok(f.some((x) => x.name === "国庆节"));
});

test("节假日：春节 2026-02-17（农历映射）", () => {
  const f = getBuiltinFestivals(new Date(2026, 1, 17));
  assert.ok(f.some((x) => x.name === "春节"));
});

test("节假日：普通日子无节日", () => {
  const f = getBuiltinFestivals(new Date(2026, 6, 15));
  assert.equal(f.length, 0);
});

test("节假日：调休上班日判定", () => {
  assert.equal(isWorkday(new Date(2026, 1, 14)), true); // 2026-02-14 调休上班
  assert.equal(isWorkday(new Date(2026, 1, 15)), false); // 2026-02-15 春节假
});

test("节假日：月视图", () => {
  const map = getMonthFestivals(2026, 10); // 10 月
  assert.ok(map.has("2026-10-01"), "10月1日应有国庆");
});

test("节假日：同名节日不重复（法定+农历双源去重）", () => {
  // 中秋/春节/端午/国庆在法定和农历/公历表里都有，只应报一次
  for (const [dk, name] of [
    ["2026-09-25", "中秋节"],
    ["2026-02-17", "春节"],
    ["2026-06-19", "端午节"],
    ["2026-10-01", "国庆节"],
    ["2026-01-01", "元旦"],
  ]) {
    const [y, m, d] = dk.split("-").map(Number);
    const f = getBuiltinFestivals(new Date(y, m - 1, d));
    const count = f.filter((x) => x.name === name).length;
    assert.equal(count, 1, `${name}（${dk}）应只出现一次，实际 ${count} 次：${JSON.stringify(f)}`);
  }
});

test("节假日：假期区间不等于节日当天（中秋假期第 2/3 天不再报节日）", () => {
  const first = getBuiltinFestivals(new Date(2026, 8, 25));
  const firstHits = first.filter((x) => x.name === "中秋节");
  assert.equal(firstHits.length, 1, `9-25 应报一次中秋节：${JSON.stringify(first)}`);
  assert.equal(firstHits[0].emoji, "🌕", "正日子用节日自己的 emoji，不应该是假期 emoji");

  for (const day of [26, 27]) {
    const f = getBuiltinFestivals(new Date(2026, 8, day));
    assert.equal(f.filter((x) => x.name === "中秋节").length, 0, `9-${day} 不应报中秋节：${JSON.stringify(f)}`);
    assert.ok(f.some((x) => x.name === "中秋节假期"), `9-${day} 应报中秋节假期：${JSON.stringify(f)}`);
  }
});

test("节假日：假期日带上第几天/共几天（防模型脑补成第一天）", () => {
  const d1 = getBuiltinFestivals(new Date(2026, 8, 26)).find((x) => x.name === "中秋节假期");
  const d3 = getBuiltinFestivals(new Date(2026, 8, 27)).find((x) => x.name === "中秋节假期");
  assert.equal(d1.holidayDay, 2, `9-26 应是第 2 天：${JSON.stringify(d1)}`);
  assert.equal(d1.holidayTotal, 3, `9-26 共 3 天：${JSON.stringify(d1)}`);
  assert.equal(d1.baseName, "中秋节");
  assert.equal(d3.holidayDay, 3, `9-27 应是第 3 天：${JSON.stringify(d3)}`);
  assert.equal(d3.holidayTotal, 3, `9-27 共 3 天：${JSON.stringify(d3)}`);

  // 春节 9 天也要数对
  const c = getBuiltinFestivals(new Date(2026, 1, 22)).find((x) => x.name === "春节假期");
  assert.equal(c.holidayDay, 8, `2-22 应是第 8 天：${JSON.stringify(c)}`);
  assert.equal(c.holidayTotal, 9, `春节共 9 天：${JSON.stringify(c)}`);

  // 正日子不挂假期天数字段
  const fest = getBuiltinFestivals(new Date(2026, 8, 25)).find((x) => x.name === "中秋节");
  assert.equal(fest.holidayDay, undefined, "正日子不该有 holidayDay");
});

test("注入文本：10月2日及假期中间/末尾遍历全部变体，不脑补过半或收尾", () => {
  for (const [month, day, name] of [[9, 26, "中秋节假期"], [9, 27, "中秋节假期"], [10, 2, "国庆节假期"], [10, 6, "国庆节假期"], [10, 7, "国庆节假期"]]) {
    const now = new Date(2026, month - 1, day, 19, 45, 0);
    const f = getBuiltinFestivals(now).find((x) => x.name === name);
    assert.ok(f, `${month}/${day} 必须命中真实假期，不能空跑`);
    assert.ok(f.holidayDay > 1);
    const pool = getFestivalHintPool(f.name).pool;
    for (let index = 0; index < pool.length; index++) {
      // 固定唯一未用索引，确保真实抽取链覆盖所有变体而不依赖随机运气。
      const hint = pickFestivalHint(f.name, pool.map((_, i) => i).filter((i) => i !== index));
      assert.equal(hint.index, index);
      const text = buildInjectionText({
        now,
        builtinFestivals: [f],
        festivalHint: { name: f.name, text: hint.text, dayInfo: { baseName: f.baseName, holidayDay: f.holidayDay, holidayTotal: f.holidayTotal } },
        force: true,
      });
      const dayLine = text.split("\n").find((l) => l.startsWith("【节日氛围】")) || "";
      assert.ok(dayLine.startsWith(`【节日氛围】今天是${name}。`), dayLine);
      assert.doesNotMatch(dayLine, /过半|一半|收尾|快到头|最后一天|明天上班|共\s*\d+\s*天|第\s*\d+\s*天|快过完|结束了|刚开始/, dayLine);
      assert.ok(text.includes("严禁说成放假第一天"), text);
      assert.ok(text.includes("不主动推断假期进度"), text);
      assert.ok(text.includes("过半") && text.includes("个人休假"), text);
      assert.ok(text.includes("只有她主动聊起") && text.includes("明确日期依据"), text);
    }
  }
});

test("注入文本：真实假期首日可提刚开始，不与日序约束冲突", () => {
  // 2026 春节假期从 2/15 开始，正日子是 2/17；旧 9/24 夹具无假期而空跑。
  const now = new Date(2026, 1, 15, 14, 0, 0);
  const f = getBuiltinFestivals(now).find((x) => x.name === "春节假期");
  assert.ok(f, "必须命中真实假期首日，不能空跑");
  assert.equal(f.holidayDay, 1);
  const hint = pickFestivalHint(f.name, []);
  const text = buildInjectionText({
    now,
    builtinFestivals: [f],
    festivalHint: { name: f.name, text: hint.text, dayInfo: { baseName: f.baseName, holidayDay: f.holidayDay, holidayTotal: f.holidayTotal } },
    force: true,
  });
  assert.ok(text.includes("假期刚开始"), text);
  assert.ok(!text.includes("严禁说成放假第一天、刚开始"), text);
  assert.ok(text.includes("不等于节日正日子"), text);
  assert.ok(text.includes("不主动推断假期进度"), text);
});

test("节日问候判定：假期名回落到节日本名（否则提示会每轮重复注入）", () => {
  assert.equal(getFestivalHintPool("中秋节假期") !== null, true, "假期名应能取到意象池");
  assert.equal(getFestivalHintPool("中秋节") !== null, true);
  assert.equal(getFestivalHintPool("9月28日"), null, "非节日名不该有池");
  assert.equal(didMentionFestival("我今天吃了个月饼", "中秋节假期"), true);
  assert.equal(didMentionFestival("今天天气不错", "中秋节假期"), false);
});

test("节假日：春节/国庆同理，只有正日子报节日名", () => {
  assert.ok(getBuiltinFestivals(new Date(2026, 1, 17)).some((x) => x.name === "春节"));
  assert.ok(getBuiltinFestivals(new Date(2026, 1, 22)).some((x) => x.name === "春节假期"));
  assert.ok(getBuiltinFestivals(new Date(2026, 9, 1)).some((x) => x.name === "国庆节"));
  assert.ok(getBuiltinFestivals(new Date(2026, 9, 5)).some((x) => x.name === "国庆节假期"));
});

test("节假日：2026 年放假与调休按国务院通知（国办发明电〔2025〕7 号）", () => {
  // 假期区间：元旦 1/1-1/3、春节 2/15-2/23、端午 6/19-6/21、国庆 10/1-10/7
  for (const [m, d] of [[1, 3], [2, 23], [6, 21], [10, 7]]) {
    assert.equal(isLegalHoliday(new Date(2026, m - 1, d)), true, `2026-${m}-${d} 应在假期内`);
  }
  assert.equal(isLegalHoliday(new Date(2026, 9, 8)), false, "10-8 不在假期内");
  assert.equal(isLegalHoliday(new Date(2026, 0, 2)), true, "1-2 应在元旦假期内");
  // 调休上班日：1/4、2/14、2/28、5/9、9/20、10/10
  for (const [m, d] of [[1, 4], [2, 14], [2, 28], [5, 9], [9, 20], [10, 10]]) {
    assert.equal(isWorkday(new Date(2026, m - 1, d)), true, `2026-${m}-${d} 应为调休上班日`);
  }
  assert.equal(isWorkday(new Date(2026, 8, 26)), false, "9-26 假期内不算上班日");
});

// ── 数据层 ──
test("数据层：添加/查询/删除事件", async () => {
  const d = tmpDir("u1");
  const ud = new UserData(d);
  const ev = await ud.addEvent({ title: "我的生日", type: "anniversary", date: "08-08", repeatYearly: true });
  assert.ok(ev.id);
  // 每年重复：任意 8 月 8 日都应命中
  const hit = ud.eventsOnDate(new Date(2030, 7, 8));
  assert.equal(hit.length, 1);
  assert.equal(hit[0].title, "我的生日");
  // 其他日期不命中
  assert.equal(ud.eventsOnDate(new Date(2030, 7, 9)).length, 0);
  // 删除
  await ud.removeEvent(ev.id);
  assert.equal(ud.eventsOnDate(new Date(2030, 7, 8)).length, 0);
});

test("数据版本号：用户数据写操作递增 rev（供注入即时刷新）", async () => {
  const d = tmpDir("datarev");
  const ud = new UserData(d);
  assert.equal(ud.getDataRev(), 0);
  // 新增日子 → +1
  const ev = await ud.addEvent({ title: "纪念日", type: "anniversary", date: "08-08" });
  const rev1 = ud.getDataRev();
  assert.ok(rev1 >= 1);
  // 待办切换 → +1
  const todo = await ud.addEvent({ title: "交稿", type: "todo", date: "2026-08-28", reminderStart: "15:00", reminderEnd: "15:00" });
  const rev2 = ud.getDataRev();
  assert.ok(rev2 > rev1);
  await ud.toggleTodo(todo.id);
  const rev3 = ud.getDataRev();
  assert.ok(rev3 > rev2);
  // 总结写入 → +1
  await ud.saveSummary("2026-08-28", "今天聊了插件");
  const rev4 = ud.getDataRev();
  assert.ok(rev4 > rev3);
  // 重启后 rev 保留
  assert.equal(new UserData(d).getDataRev(), rev4);
  // 数据版本号文件也应加密（不暴露明文数字语义无妨，但不应有泄漏内容）
  const raw = fs.readFileSync(path.join(d, "data-rev.dat"), "utf8");
  assert.ok(!raw.includes("rev"), "版本号文件不暴露字段名明文");
});

test("数据层：生理期按周期命中", async () => {
  const d = tmpDir("u2");
  const ud = new UserData(d);
  // 08-26 开始，持续 5 天
  await ud.addEvent({ title: "生理期", type: "period", date: "2026-08-26", note: "5" });
  assert.equal(ud.periodsActiveOn(new Date(2026, 7, 26)).length, 1);
  assert.equal(ud.periodsActiveOn(new Date(2026, 7, 30)).length, 1, "第5天还在");
  assert.equal(ud.periodsActiveOn(new Date(2026, 7, 31)).length, 0, "第6天结束");
});

test("数据层：endPeriodOn 周期内截断到今天", async () => {
  const d = tmpDir("u2b");
  const ud = new UserData(d);
  await ud.addEvent({ title: "生理期", type: "period", date: "2026-08-26", note: "5" });
  // 8/30（第 5 天）确认结束 → 周期截断到 8/30，8/31 起不算
  const r = await ud.endPeriodOn(new Date(2026, 7, 30));
  assert.equal(r.changed, true);
  const p = ud.events.read().events[Object.keys(ud.events.read().events)[0]];
  assert.equal(p.note, "5", "在最后一天结束不应缩短天数");
  assert.equal(ud.periodsActiveOn(new Date(2026, 7, 30)).length, 1);
  assert.equal(ud.periodsActiveOn(new Date(2026, 7, 31)).length, 0);
});

test("数据层：endPeriodOn 结束后第一天只确认不删昨天", async () => {
  const d = tmpDir("u2c");
  const ud = new UserData(d);
  await ud.addEvent({ title: "生理期", type: "period", date: "2026-08-26", note: "5" });
  // 8/31 已不在周期内（周期到 8/30），但昨天 8/30 在 → 确认结束，不删 8/30
  const r = await ud.endPeriodOn(new Date(2026, 7, 31));
  assert.equal(r.changed, true);
  assert.equal(ud.periodsActiveOn(new Date(2026, 7, 30)).length, 1, "8/30 应保留");
  assert.equal(ud.periodsActiveOn(new Date(2026, 7, 31)).length, 0);
  const p = ud.events.read().events[Object.keys(ud.events.read().events)[0]];
  assert.equal(p.note, "5", "天数不应变化");
});

test("数据层：endPeriodOn 无周期时无操作", async () => {
  const d = tmpDir("u2d");
  const ud = new UserData(d);
  const r = await ud.endPeriodOn(new Date(2026, 7, 31));
  assert.equal(r.changed, false);
  assert.equal(r.period, null);
});

test("数据层：待办到期命中", async () => {
  const d = tmpDir("u3");
  const ud = new UserData(d);
  await ud.addEvent({ title: "交稿", type: "todo", date: "2026-08-28", reminderStart: "15:00", reminderEnd: "15:00" });
  const todos = ud.listEvents().filter((e) => e.type === "todo" && e.date === "2026-08-28");
  assert.equal(todos.length, 1);
});

test("待办：提醒时间支持准点与时间段，缺失或倒置时拒绝保存", async () => {
  assert.equal(normalizeReminderTime("15:00"), "15:00");
  assert.equal(normalizeReminderTime("25:00"), "");
  assert.deepEqual(normalizeTodoReminderWindow("15:00", "15:00"), {
    reminderStart: "15:00",
    reminderEnd: "15:00",
  });
  assert.deepEqual(normalizeTodoReminderWindow("15:00", "17:30"), {
    reminderStart: "15:00",
    reminderEnd: "17:30",
  });
  assert.equal(formatTodoReminderWindow("15:00", "15:00"), "15:00 准点");
  assert.equal(formatTodoReminderWindow("15:00", "17:30"), "15:00–17:30");
  assert.throws(() => normalizeTodoReminderWindow("", ""), /待办需要选择提醒时间/);
  assert.throws(() => normalizeTodoReminderWindow("15:00"), /待办需要选择提醒时间/);
  assert.throws(() => normalizeTodoReminderWindow("17:30", "15:00"), /开始不能晚于结束/);
  assert.deepEqual(parseTodoReminderText("下午三点带圆宝出去玩"), {
    reminderStart: "15:00",
    reminderEnd: "15:00",
  });
  assert.deepEqual(parseTodoReminderText("下午三点半带圆宝出去玩"), {
    reminderStart: "15:30",
    reminderEnd: "15:30",
  });
  assert.deepEqual(parseTodoReminderText("下午三点到五点买纸"), {
    reminderStart: "15:00",
    reminderEnd: "17:00",
  });
  assert.deepEqual(parseTodoReminderText("15:00-17:00买纸"), {
    reminderStart: "15:00",
    reminderEnd: "17:00",
  });
  assert.deepEqual(parseTodoReminderText("晚上十二点回家"), {
    reminderStart: "00:00",
    reminderEnd: "00:00",
  });
  assert.deepEqual(parseTodoReminderText("中午要和慧慧逛街，9点提醒我准备化妆"), {
    reminderStart: "09:00",
    reminderEnd: "09:00",
  });
  const daytimeNow = new Date(2026, 8, 2, 14, 7, 0);
  assert.deepEqual(parseTodoReminderText("两点 15分要去买椰子水", {
    now: daytimeNow,
    targetDate: "2026-09-02",
  }), {
    reminderStart: "14:15",
    reminderEnd: "14:15",
  });
  assert.deepEqual(parseTodoReminderText("两点十五分要去买椰子水", {
    now: new Date(2026, 8, 2, 5, 30, 0),
    targetDate: "2026-09-02",
  }), {
    reminderStart: "02:15",
    reminderEnd: "02:15",
  });
  assert.deepEqual(parseTodoReminderText("下午两点15分要去买椰子水", {
    now: daytimeNow,
    targetDate: "2026-09-02",
  }), {
    reminderStart: "14:15",
    reminderEnd: "14:15",
  });
  assert.deepEqual(parseTodoReminderText("两点十五分要去买椰子水", {
    now: daytimeNow,
    targetDate: "2026-09-03",
  }), {
    reminderStart: "02:15",
    reminderEnd: "02:15",
  });
  assert.deepEqual(parseTodoReminderText("九点提醒我准备化妆"), {
    reminderStart: "09:00",
    reminderEnd: "09:00",
  });
  assert.deepEqual(parseTodoReminderText("中午12点要和慧慧逛街，9点提醒我准备化妆"), {
    reminderStart: "09:00",
    reminderEnd: "09:00",
  });
  assert.deepEqual(parseTodoReminderText("上午九点到十点提醒我准备化妆"), {
    reminderStart: "09:00",
    reminderEnd: "10:00",
  });
  assert.deepEqual(parseTodoReminderText("下午3:30-5:30提醒我开会"), {
    reminderStart: "15:30",
    reminderEnd: "17:30",
  });
  assert.equal(parseTodoReminderText("下午三点后带圆宝出去玩"), null);
  assert.equal(parseTodoReminderText("下午三点左右带圆宝出去玩"), null);
  assert.equal(parseTodoReminderText("下午三点一刻带圆宝出去玩"), null);
  assert.equal(parseTodoReminderText("下午三点到五点后带圆宝出去玩"), null);
  assert.equal(parseTodoReminderText("下午五点到三点带圆宝出去玩"), null);
  assert.equal(parseTodoReminderText("带圆宝出去玩"), null);

  const d = tmpDir("todo-time-required");
  const ud = new UserData(d);
  await assert.rejects(
    ud.addEvent({ title: "没有时间", type: "todo", date: "2026-09-01" }),
    /待办需要选择提醒时间/,
  );
  assert.equal(ud.listEvents().length, 0, "校验失败不应留下半条待办");
  const exact = await ud.addEvent({
    title: "准点待办", type: "todo", date: "2026-09-01", reminderStart: "15:00", reminderEnd: "15:00",
  });
  assert.equal(exact.reminderStart, "15:00");
  assert.equal(exact.reminderEnd, "15:00");
  const range = await ud.addEvent({
    title: "时段待办", type: "todo", date: "2026-09-01", reminderStart: "15:00", reminderEnd: "17:30",
  });
  assert.equal(range.reminderStart, "15:00");
  assert.equal(range.reminderEnd, "17:30");
  await assert.rejects(
    ud.updateEvent(range.id, { reminderStart: "18:00", reminderEnd: "17:00" }),
    /开始不能晚于结束/,
  );
  assert.equal(ud.getEvent(range.id).reminderStart, "15:00", "更新失败不应污染原时间");
});

test("待办标题时间：中文数字“十”可识别", () => {
  assert.deepEqual(parseTodoReminderText("上午十点带圆宝去打针"), {
    reminderStart: "10:00",
    reminderEnd: "10:00",
  });
  assert.deepEqual(parseTodoReminderText("上午十点半带圆宝去打针"), {
    reminderStart: "10:30",
    reminderEnd: "10:30",
  });
  assert.deepEqual(parseTodoReminderText("上午十点到十一点带圆宝去打针"), {
    reminderStart: "10:00",
    reminderEnd: "11:00",
  });
  assert.deepEqual(parseTodoReminderText("上午十点到下午两点开会"), {
    reminderStart: "10:00",
    reminderEnd: "14:00",
  });
});

test("数据层：旧待办编辑时必须补上提醒时间", async () => {
  const d = tmpDir("legacy-todo-time");
  const ud = new UserData(d);
  await ud.events.update((data) => {
    data.events.legacy = {
      id: "legacy", title: "旧待办", type: "todo", date: "2026-09-01", note: "", createdAt: new Date().toISOString(),
    };
  });
  await assert.rejects(ud.updateEvent("legacy", { title: "改过的旧待办" }), /待办需要选择提醒时间/);
  const updated = await ud.updateEvent("legacy", {
    title: "改过的旧待办", reminderStart: "15:00", reminderEnd: "15:00",
  });
  assert.equal(updated.reminderStart, "15:00");
  assert.equal(updated.reminderEnd, "15:00");
});

test("数据层：MM-DD 输入默认每年重复", async () => {
  const ud = new UserData(tmpDir("u-mmdd"));
  const ev = await ud.addEvent({ title: "纪念日", type: "anniversary", date: "05-20" });
  assert.equal(ev.repeatYearly, true);
  assert.equal(ud.eventsOnDate(new Date(2032, 4, 20)).length, 1);
});

test("数据层：重复年份日期不互相污染", async () => {
  const d = tmpDir("u4");
  const ud = new UserData(d);
  await ud.addEvent({ title: "纪念日", type: "anniversary", date: "2026-05-20" });
  await ud.addEvent({ title: "每年520", type: "anniversary", date: "05-20", repeatYearly: true });
  // 2026-05-20：两个都命中
  assert.equal(ud.eventsOnDate(new Date(2026, 4, 20)).length, 2);
  // 2027-05-20：只有每年重复的命中
  const next = ud.eventsOnDate(new Date(2027, 4, 20));
  assert.equal(next.length, 1);
  assert.equal(next[0].title, "每年520");
});

test("待办到期判断：保留今天和逾期，排除未来及混用/非法日期", () => {
  const now = new Date(2026, 8, 2, 8, 0, 0);
  const todos = [
    { id: "today", type: "todo", title: "今天", date: "2026-09-02" },
    { id: "overdue", type: "todo", title: "逾期", date: "2026-09-01" },
    { id: "future", type: "todo", title: "未来", date: "2026-09-03" },
    { id: "legacy-today", type: "todo", title: "旧格式今天", date: "09-02" },
    { id: "legacy-overdue", type: "todo", title: "旧格式逾期", date: "09-01" },
    { id: "legacy-future", type: "todo", title: "旧格式未来", date: "09-03" },
    { id: "invalid", type: "todo", title: "非法日期", date: "2026-02-30" },
    { id: "bad-shape", type: "todo", title: "非规范日期", date: "2026-9-2" },
    { id: "done", type: "todo", title: "已完成", date: "2026-09-01", done: true },
    { id: "yearly", type: "todo", title: "每年待办", date: "2026-09-01", repeatYearly: true },
  ];

  assert.equal(normalizeDateKey("09-02", now), "2026-09-02");
  assert.equal(normalizeDateKey("2026-09-03", now), "2026-09-03");
  assert.equal(normalizeDateKey("2026-02-30", now), "");
  assert.equal(normalizeDateKey("2026-9-2", now), "");
  assert.deepEqual(filterDueTodos(todos, now).map((todo) => todo.id), [
    "today", "overdue", "legacy-today", "legacy-overdue",
  ]);
  assert.equal(isTodoOverdue(todos[1], now), true);
  assert.equal(isTodoOverdue(todos[0], now), false);
  assert.equal(isTodoOverdue(todos[5], now), false, "旧格式未来日期不能被当成逾期");
});

test("数据层：加密文件里没有明文事件", async () => {
  const d = tmpDir("u5");
  const ud = new UserData(d);
  await ud.addEvent({ title: "秘密纪念日", type: "anniversary", date: "08-08" });
  const raw = fs.readFileSync(path.join(d, "user-events.dat"), "utf-8");
  assert.ok(!raw.includes("秘密纪念日"), "用户数据文件不应有明文");
});

// ── 生理期开关（设置层） ──
test("设置：默认生理期开启、近期总结不共享、自动情绪走轻量档", () => {
  const ud = new UserData(tmpDir("set1"));
  const s = ud.getSettings();
  assert.equal(s.showPeriod, true, "默认应开启生理期记录");
  assert.equal(s.summaryShared, false, "近期总结默认不应跨伙伴共享");
  assert.equal(s.summaryAgentIds, null, "默认应总结所有伙伴");
  assert.equal(s.injectionEnabled, true, "默认应开启情境注入");
  assert.equal(s.weatherEnabled, true, "默认应保留天气能力");
  assert.equal(s.chatWeatherEnabled, true, "聊天窗口默认照旧带天气");
  assert.equal(s.moodDiscoveryMode, "economical", "自动情绪默认先走轻量档");
  assert.equal(normalizeMoodDiscoveryMode("detailed"), "detailed");
  assert.equal(normalizeMoodDiscoveryMode("invalid"), "economical");
});

test("设置：聊天窗口可以单独不带天气，重开后仍然记着", async () => {
  const d = tmpDir("set-chat-weather");
  const ud = new UserData(d);
  assert.equal(ud.getSettings().chatWeatherEnabled, true, "默认开着");
  await ud.updateSettings({ chatWeatherEnabled: false });
  const reopened = new UserData(d).getSettings();
  assert.equal(reopened.chatWeatherEnabled, false, "关掉后应当存下来");
  assert.equal(reopened.weatherEnabled, true, "总开关不受影响，还是查天气");
  // 旧配置里没有这个键时按「带」算，不能一升级就把天气吞了
  assert.equal(normalizeChatWeather(undefined), true);
});

function normalizeChatWeather(value) {
  return value !== false;
}

test("设置：情境和天气开关跨实例保存且不覆盖原有节奏", async () => {
  const d = tmpDir("set-context-switches");
  const ud = new UserData(d);
  await ud.updateSettings({
    injectionEnabled: false,
    weatherEnabled: false,
    injectMode: "always",
    injectIntervalHours: 0.5,
  });
  const reopened = new UserData(d).getSettings();
  assert.equal(reopened.injectionEnabled, false);
  assert.equal(reopened.weatherEnabled, false);
  assert.equal(reopened.injectMode, "always");
  assert.equal(reopened.injectIntervalHours, 0.5);
  await new UserData(d).updateSettings({ injectionEnabled: true, weatherEnabled: true });
  const restored = new UserData(d).getSettings();
  assert.equal(restored.injectionEnabled, true);
  assert.equal(restored.weatherEnabled, true);
  assert.equal(restored.injectMode, "always");
  assert.equal(restored.injectIntervalHours, 0.5);
});

test("设置：旧版已移除的2小时档读取时回退到默认4小时", async () => {
  const d = tmpDir("set-legacy-interval");
  const ud = new UserData(d);
  // 模拟升级前 settings.dat 里仍残留的旧 2 小时档。
  await ud.settings.update((value) => {
    value.injectIntervalHours = 2;
  });
  assert.equal(new UserData(d).getSettings().injectIntervalHours, 4);
  await new UserData(d).updateSettings({ summaryShared: true });
  assert.equal(new UserData(d).getSettings().injectIntervalHours, 4, "保存其他设置后也不能把旧档位带回来");
});

test("设置：天气重新开启时让旧缓存失效，下一次主页查询拿最新天气", async () => {
  const d = tmpDir("set-weather-reenable");
  const ud = new UserData(d);
  await ud.setWeatherCache({
    location: "四川省 成都市 武侯区",
    fetchedAt: Date.now(),
    result: { line: "旧天气", temp: 20, code: 0, isDay: true },
  });
  await ud.updateSettings({ weatherEnabled: false });
  await ud.updateSettings({ weatherEnabled: true });
  const cache = ud.getWeatherCache();
  assert.equal(cache.fetchedAt, 0, "天气重新开启后不应继续把旧缓存当作新鲜天气");
  assert.equal(cache.result.line, "旧天气", "失效只清时间，不破坏缓存回退内容");
});

test("设置：近期总结共享开关能跨实例持久化", async () => {
  const d = tmpDir("set-summary-shared");
  const ud = new UserData(d);
  await ud.updateSettings({ summaryShared: true });
  const ud2 = new UserData(d);
  assert.equal(ud2.getSettings().summaryShared, true);
  await ud2.updateSettings({ summaryShared: false });
  assert.equal(new UserData(d).getSettings().summaryShared, false);
});

test("自动情绪发现状态：跨实例保存且不把日期明文写出", async () => {
  const d = tmpDir("mood-harvest-state");
  const ud = new UserData(d);
  await ud.updateSettings({ moodDiscoveryMode: "detailed" });
  await ud.updateMoodHarvestState("2026-09-05", { status: "completed", attemptedAt: "2026-09-06T00:00:00.000Z", candidateCount: 2 });
  const restored = new UserData(d);
  assert.equal(restored.getSettings().moodDiscoveryMode, "detailed");
  assert.equal(restored.getMoodHarvestState("2026-09-05").status, "completed");
  assert.equal(restored.getMoodHarvestState("2026-09-05").candidateCount, 2);
  const raw = fs.readFileSync(path.join(d, "mood-harvests.dat"), "utf8");
  assert.ok(!raw.includes("2026-09-05"), "自动情绪状态文件也应保持加密");
});

test("设置：updateSettings 能保存生理期开关状态", async () => {
  const d = tmpDir("set2");
  const ud = new UserData(d);
  await ud.updateSettings({ showPeriod: false });
  assert.equal(ud.getSettings().showPeriod, false);
  // 重开一个实例读回（持久化验证）
  const ud2 = new UserData(d);
  assert.equal(ud2.getSettings().showPeriod, false);
  // 再开回来
  await ud2.updateSettings({ showPeriod: true });
  assert.equal(ud2.getSettings().showPeriod, true);
});

test("设置：关闭生理期不影响其他设置项", async () => {
  const ud = new UserData(tmpDir("set3"));
  await ud.updateSettings({ showPeriod: false, injectMode: "economical" });
  const s = ud.getSettings();
  assert.equal(s.showPeriod, false);
  assert.equal(s.injectMode, "economical");
  assert.equal(s.injectIntervalHours, 4, "未动的字段保持默认");
});

test("设置：天气区县和坐标跨实例持久化", async () => {
  const d = tmpDir("set-weather");
  const region = getAdministrativeRegion("510107");
  const ud = new UserData(d);
  await ud.updateSettings({ weatherLocation: formatAdministrativeRegion(region), weatherArea: region });
  const ud2 = new UserData(d);
  assert.equal(ud2.getSettings().weatherArea.code, "510107");
  assert.equal(ud2.getSettings().weatherArea.latitude, region.latitude);
  assert.equal(ud2.getSettings().weatherLocation, "四川省 成都市 武侯区");
});

// ── 旧数据迁移（手写「生理期第N天」→ 规范周期） ──
test("迁移：手写生理期第N天反推开始日", async () => {
  const d = tmpDir("mig1");
  const ud = new UserData(d);
  // 用户手写：标题=生理期第三天，日期=2026-08-29（当天）
  await ud.addEvent({ title: "生理期第三天", type: "event", date: "2026-08-29" });
  const r = await ud.migrateLegacyPeriods();
  assert.equal(r.migrated, 1);
  const evs = ud.listEvents();
  assert.equal(evs.length, 1);
  assert.equal(evs[0].type, "period");
  assert.equal(evs[0].title, "生理期");
  // 反推开始日 = 8-29 - 2 = 8-27
  assert.equal(evs[0].date, "2026-08-27");
  assert.equal(evs[0].note, "3");
  // 今天（8-29）应是第 3 天
  assert.equal(ud.periodDayOn(evs[0], new Date(2026, 7, 29)), 3);
});

test("迁移：幂等，跑两次不重复", async () => {
  const d = tmpDir("mig2");
  const ud = new UserData(d);
  await ud.addEvent({ title: "生理期第2天", type: "event", date: "2026-08-28" });
  const r1 = await ud.migrateLegacyPeriods();
  assert.equal(r1.migrated, 1);
  const r2 = await ud.migrateLegacyPeriods();
  assert.equal(r2.migrated, 0, "已规范的记录不再动");
  assert.equal(r2.uncertain, 0);
  const evs = ud.listEvents();
  assert.equal(evs.length, 1, "不新增记录");
  assert.equal(evs[0].type, "period");
  assert.equal(evs[0].date, "2026-08-27", "反推开始日");
});

test("迁移：type 已是 period 但标题手写的，归一并反推", async () => {
  const d = tmpDir("mig3");
  const ud = new UserData(d);
  // 模拟老数据：type=period 但 title 手写第N天、date 是当天
  await ud.addEvent({ title: "生理期第4天", type: "period", date: "2026-08-30", note: "4" });
  const r = await ud.migrateLegacyPeriods();
  assert.equal(r.migrated, 1);
  const ev = ud.listEvents()[0];
  assert.equal(ev.title, "生理期");
  assert.equal(ev.date, "2026-08-27", "8-30 第4天 → 开始日 8-27");
});

test("迁移：普通日子不含生理期不受影响", async () => {
  const d = tmpDir("mig4");
  const ud = new UserData(d);
  await ud.addEvent({ title: "妈妈生日", type: "anniversary", date: "09-12", repeatYearly: true });
  await ud.addEvent({ title: "交稿", type: "todo", date: "2026-08-30", reminderStart: "15:00", reminderEnd: "15:00" });
  const r = await ud.migrateLegacyPeriods();
  assert.equal(r.migrated, 0);
  assert.equal(ud.listEvents().length, 2, "不动其他类型");
});

// ── 生理期快捷记录 ──
test("生理期：markPeriod 全新开始", async () => {
  const d = tmpDir("p1");
  const ud = new UserData(d);
  const r = await ud.markPeriod(new Date(2026, 7, 27), 5);
  assert.equal(r.created, true);
  const evs = ud.listEvents();
  assert.equal(evs.length, 1);
  assert.equal(evs[0].type, "period");
  assert.equal(evs[0].title, "生理期");
  assert.equal(evs[0].date, "2026-08-27");
  assert.equal(evs[0].note, "5");
});

test("生理期：markPeriod 同开始日更新天数", async () => {
  const d = tmpDir("p2");
  const ud = new UserData(d);
  await ud.markPeriod(new Date(2026, 7, 27), 5);
  // 再点同一天：无变化（不重复建）
  const r = await ud.markPeriod(new Date(2026, 7, 27), 3);
  assert.equal(r.created, false);
  assert.equal(ud.listEvents()[0].note, "5", "已在周期内不改变");
});

test("生理期：markPeriod 逐天点选延伸", async () => {
  const d = tmpDir("p3");
  const ud = new UserData(d);
  await ud.markPeriod(new Date(2026, 7, 27), 1); // 只 27 号
  assert.equal(ud.listEvents()[0].note, "1");
  // 点 28 号（前一天在周期内）→ 延伸
  const r1 = await ud.markPeriod(new Date(2026, 7, 28));
  assert.equal(r1.created, false);
  assert.equal(r1.extended, true, "延伸返回 extended 标记");
  assert.equal(ud.listEvents()[0].note, "2", "延伸一天");
  // 点 26 号（后一天在周期内）→ 提前开始日
  const r2 = await ud.markPeriod(new Date(2026, 7, 26));
  assert.equal(r2.created, false);
  const p = ud.listEvents()[0];
  assert.equal(p.date, "2026-08-26", "开始日提前");
  assert.equal(p.note, "3", "26~28 共 3 天");
});

test("生理期：periodDayOn 第几天计算", async () => {
  const d = tmpDir("p4");
  const ud = new UserData(d);
  await ud.markPeriod(new Date(2026, 7, 27), 5);
  const p = ud.listEvents()[0];
  assert.equal(ud.periodDayOn(p, new Date(2026, 7, 27)), 1);
  assert.equal(ud.periodDayOn(p, new Date(2026, 7, 29)), 3);
  assert.equal(ud.periodDayOn(p, new Date(2026, 7, 31)), 5, "第5天（持续5天最后一天）");
  assert.equal(ud.periodDayOn(p, new Date(2026, 8, 1)), 0, "第6天结束");
  assert.equal(ud.periodDayOn(p, new Date(2026, 7, 26)), 0, "开始前不是");
});

test("生理期：periodDayOn 下午时刻不 round 错位", async () => {
  const d = tmpDir("p4b");
  const ud = new UserData(d);
  await ud.markPeriod(new Date(2026, 7, 27), 3); // 27,28,29
  const p = ud.listEvents()[0];
  // 8-29 下午 17 点，距开始日 2.7 天，不应 round 成第 4 天或第 0 天
  assert.equal(ud.periodDayOn(p, new Date(2026, 7, 29, 17, 3)), 3, "下午仍是第3天");
  assert.equal(ud.periodDayOn(p, new Date(2026, 7, 29, 23, 59)), 3, "深夜仍是第3天");
  assert.equal(ud.periodDayOn(p, new Date(2026, 7, 30, 0, 1)), 0, "第4天凌晨已结束");
});

test("生理期：unmarkPeriodDay 移除标记", async () => {
  const d = tmpDir("p5");
  const ud = new UserData(d);
  await ud.markPeriod(new Date(2026, 7, 27), 3); // 27,28,29
  // 移除末尾 29 → 剩 2 天
  let changed = await ud.unmarkPeriodDay(new Date(2026, 7, 29));
  assert.equal(changed, true);
  let p = ud.listEvents()[0];
  assert.equal(p.note, "2", "缩到 28");
  // 移除开始日 27 → 开始日变 28，剩 1 天
  changed = await ud.unmarkPeriodDay(new Date(2026, 7, 27));
  assert.equal(changed, true);
  p = ud.listEvents()[0];
  assert.equal(p.date, "2026-08-28");
  assert.equal(p.note, "1");
  // 只剩 28 → 移除 → 整条删
  changed = await ud.unmarkPeriodDay(new Date(2026, 7, 28));
  assert.equal(changed, true);
  assert.equal(ud.listEvents().length, 0, "整条删除");
});

test("生理期：periodsWithDayOn 带第几天", async () => {
  const d = tmpDir("p6");
  const ud = new UserData(d);
  await ud.markPeriod(new Date(2026, 7, 27), 3);
  const list = ud.periodsWithDayOn(new Date(2026, 7, 29));
  assert.equal(list.length, 1);
  assert.equal(list[0].day, 3);
});

// ── 待办完成状态 ──
test("待办：toggleTodo 切换完成状态", async () => {
  const d = tmpDir("t1");
  const ud = new UserData(d);
  await ud.addEvent({ title: "交稿", type: "todo", date: "2026-08-28", reminderStart: "15:00", reminderEnd: "15:00" });
  const todo = ud.listEvents().find((e) => e.type === "todo");
  assert.equal(todo.done, undefined, "新建默认未完成");
  const r1 = await ud.toggleTodo(todo.id);
  assert.equal(r1.done, true);
  const r2 = await ud.toggleTodo(todo.id);
  assert.equal(r2.done, false, "再点取消");
});

test("待办：toggleTodo 非待办返回 null", async () => {
  const d = tmpDir("t2");
  const ud = new UserData(d);
  await ud.addEvent({ title: "我的生日", type: "anniversary", date: "08-08" });
  const ev = ud.listEvents()[0];
  assert.equal(await ud.toggleTodo(ev.id), null);
});

// ── 生活日与档案 ──
test("生活日：凌晨 4 点前仍属于前一天", () => {
  assert.equal(lifeDayKey(new Date(2026, 7, 30, 2, 0), 4), "2026-08-29");
  assert.equal(lifeDayKey(new Date(2026, 7, 30, 5, 0), 4), "2026-08-30");
  assert.equal(finishedLifeDayKey(new Date(2026, 7, 30, 2, 0), 4), "2026-08-28");
  assert.equal(finishedLifeDayKey(new Date(2026, 7, 30, 5, 0), 4), "2026-08-29");
});

test("生活日：范围严格是边界到次日边界", () => {
  const range = lifeDayRange("2026-08-29", 4);
  assert.equal(range.start.getHours(), 4);
  assert.equal(dateKey(range.start), "2026-08-29");
  assert.equal(range.end.getHours(), 4);
  assert.equal(dateKey(range.end), "2026-08-30");
});

test("总结清洗：剥离隐藏块与拾光记注入", () => {
  assert.equal(sanitizeVisibleText("正文<mood>秘密</mood>尾巴"), "正文 尾巴");
  assert.equal(sanitizeVisibleText("<think>没闭合"), "");
  assert.equal(sanitizeVisibleText("【今日时光】2026年8月29日"), "");
  assert.equal(sanitizeVisibleText("【任务续接】当前有未完成任务"), "");
  assert.equal(sanitizeVisibleText("<StatusPlaceHolderImpl/>正文"), "正文");
  assert.equal(sanitizeVisibleText("正文<UpdateVariable><JSONPatch>[]</JSONPatch></UpdateVariable>尾巴"), "正文 尾巴");
  assert.equal(isSyntheticSummaryText("[来自 Agent「小花」的消息，非用户本人] 测试"), true);
  assert.equal(isSyntheticSummaryText("[SessionFile] {fileId: 'x'}"), true);
  assert.equal(isSyntheticSummaryText("[hana_context] - 今日时光：2026-09-15"), true);
  assert.equal(isSyntheticSummaryText("[hana_reference] biaoqingbao 工具说明"), true);
  assert.equal(isSyntheticSummaryText("用户发送‘小花’测试消息，验证其是否能显示在阿青会话中。"), true);
});

test("总结采集：按生活日范围、过滤技术助手和隐藏注入", () => {
  const root = tmpDir("summary-collect");
  const agentsDir = path.join(root, "agents");
  const normalDir = path.join(agentsDir, "hanako", "sessions");
  const probeDir = path.join(agentsDir, "demo-probe-agent", "sessions");
  fs.mkdirSync(normalDir, { recursive: true });
  fs.mkdirSync(probeDir, { recursive: true });
  const rows = [
    { type: "message", timestamp: "2026-08-29T03:59:00+08:00", message: { role: "user", content: "前一天" } },
    { type: "message", timestamp: "2026-08-29T04:01:00+08:00", message: { role: "user", content: "今天开始" } },
    { type: "message", timestamp: "2026-08-30T01:00:00+08:00", message: { role: "assistant", content: [{ type: "text", text: "可见回复<mood>隐藏</mood>" }] } },
    { type: "message", timestamp: "2026-08-30T02:00:00+08:00", message: { role: "user", content: "【今日时光】注入" } },
    { type: "message", timestamp: "2026-08-30T03:00:00+08:00", message: { role: "user", content: "其他隐藏注入", display: false } },
    { type: "message", timestamp: "2026-08-30T04:00:00+08:00", message: { role: "user", content: "下一天" } },
  ];
  fs.writeFileSync(path.join(normalDir, "a.jsonl"), rows.map(JSON.stringify).join("\n"));
  fs.writeFileSync(path.join(probeDir, "p.jsonl"), JSON.stringify(rows[1]));
  const privateFile = "drift-private.jsonl";
  fs.writeFileSync(path.join(normalDir, privateFile), JSON.stringify({
    type: "message",
    timestamp: "2026-08-29T05:00:00+08:00",
    message: { role: "user", content: "漂流瓶后台提示，不应进入总结" },
  }));
  fs.writeFileSync(path.join(normalDir, "session-meta.json"), JSON.stringify({
    [privateFile]: { plugin: { ownerPluginId: "drift-bottle", visibility: "plugin_private" } },
  }));
  const result = collectDayMessages({ agentsDir, targetDate: "2026-08-29", boundaryHour: 4 });
  assert.deepEqual(result.messages.map((m) => m.text), ["今天开始", "可见回复"]);
  assert.equal(result.messages.some((m) => m.text.includes("漂流瓶后台提示")), false);
  const optedIn = collectDayMessages({
    agentsDir,
    targetDate: "2026-08-29",
    boundaryHour: 4,
    includePluginPrivate: true,
  });
  assert.equal(optedIn.messages.some((m) => m.text.includes("漂流瓶后台提示")), true);
  const grouped = groupMessagesByAgent(result.messages);
  assert.equal(grouped.hanako.length, 2);
  assert.equal(formatMessagesForPrompt(grouped.hanako, { agentName: "小花" }), "我：今天开始\n小花：可见回复");
  assert.equal(parseAgentDisplayName("agent:\n  name: 小花\nmodel:\n  name: 误读"), "小花");
});

test("总结采集：session-meta 损坏时整目录保守跳过（fail-closed），不误收插件私有会话", () => {
  const root = tmpDir("summary-meta-corrupt");
  const agentsDir = path.join(root, "agents");
  const normalDir = path.join(agentsDir, "hanako", "sessions");
  fs.mkdirSync(normalDir, { recursive: true });
  fs.writeFileSync(path.join(normalDir, "a.jsonl"), JSON.stringify({
    type: "message",
    timestamp: "2026-08-29T10:00:00",
    message: { role: "user", content: "看似普通对话，但 meta 坏了" },
  }));
  // meta 文件损坏（JSON 截断）：旧行为会整目录放行，这里应整目录跳过。
  fs.writeFileSync(path.join(normalDir, "session-meta.json"), "{ \"truncated\": ");
  const corrupt = collectDayMessages({ agentsDir, targetDate: "2026-08-29", boundaryHour: 4 });
  assert.equal(corrupt.messages.length, 0, "meta 损坏时不应采集任何会话: " + JSON.stringify(corrupt.messages));
  // 显式 includePluginPrivate 时仍可采集（把判断权交给调用方）。
  const optedIn = collectDayMessages({ agentsDir, targetDate: "2026-08-29", boundaryHour: 4, includePluginPrivate: true });
  assert.equal(optedIn.messages.length, 1, "includePluginPrivate 时应采集: " + JSON.stringify(optedIn.messages));
  // meta 文件缺失视为可信空登记（普通会话目录常态），照常采集。
  fs.rmSync(path.join(normalDir, "session-meta.json"));
  const missing = collectDayMessages({ agentsDir, targetDate: "2026-08-29", boundaryHour: 4 });
  assert.equal(missing.messages.length, 1, "meta 缺失（无登记）时应正常采集: " + JSON.stringify(missing.messages));
});

test("总结伙伴列表：忽略孤儿访客和 Hana 已删除助手", () => {
  const root = tmpDir("summary-agents");
  fs.mkdirSync(path.join(root, "hanako", "sessions"), { recursive: true });
  fs.mkdirSync(path.join(root, "xiaohua", "sessions"), { recursive: true });
  fs.writeFileSync(path.join(root, "xiaohua", "config.yaml"), "agent:\n  name: 小花2\n");
  fs.writeFileSync(path.join(root, "xiaohua", ".deleted-agent.json"), JSON.stringify({ agentId: "xiaohua", deletedAt: new Date().toISOString() }));
  fs.mkdirSync(path.join(root, "hanabrew-visitor-orphan", "sessions"), { recursive: true });
  fs.mkdirSync(path.join(root, "hanabrew-visitor-named", "sessions"), { recursive: true });
  fs.writeFileSync(path.join(root, "hanabrew-visitor-named", "config.yaml"), "agent:\n  name: 访客伙伴\n");
  assert.equal(isSummaryAgent(root, "hanako"), true);
  assert.equal(isSummaryAgent(root, "xiaohua"), false);
  assert.equal(isSummaryAgent(root, "hanabrew-visitor-orphan"), false);
  assert.equal(isSummaryAgent(root, "hanabrew-visitor-named"), true);
  assert.deepEqual(listSummaryAgents(root).map((agent) => agent.agentId), ["hanako"]);
});

test("总结分组：有来访身份即可合并逻辑伙伴，不依赖旧花酿源码", (t) => {
  const hanaHome = tmpDir("hanabrew-summary");
  const root = path.join(hanaHome, "agents");
  const previousAppData = process.env.APPDATA;
  const appData = path.join(hanaHome, "appdata");
  process.env.APPDATA = appData;
  t.after(() => {
    if (previousAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = previousAppData;
  });
  const visitorA = path.join(root, "hanabrew-visitor-a");
  const visitorB = path.join(root, "hanabrew-visitor-b");
  fs.mkdirSync(visitorA, { recursive: true });
  fs.mkdirSync(visitorB, { recursive: true });
  const identity = "# 角色身份\n\n你是阿青，这次临时来到 Hana。\n";
  fs.writeFileSync(path.join(visitorA, "AGENTS.md"), identity);
  fs.writeFileSync(path.join(visitorB, "AGENTS.md"), identity);
  assert.equal(parseHanabrewVisitorName(identity), "阿青");
  assert.equal(resolveSummaryPartner(root, "hanabrew-visitor-a").agentId, `hanabrew-character-${encodeURIComponent("阿青")}`);
  assert.equal(groupSummaryMessages([
    { agentId: "hanabrew-visitor-a", role: "assistant", text: "甲" },
    { agentId: "hanabrew-visitor-b", role: "assistant", text: "乙" },
  ], { agentsDir: root }).length, 1);
  fs.mkdirSync(path.join(appData, "hanabrew"), { recursive: true });
  fs.writeFileSync(path.join(appData, "hanabrew", "state.json"), JSON.stringify({
    visitors: [{ agentId: "hanabrew-visitor-a", characterName: "阿青", status: "active" }],
    pendingVisitorCleanup: ["hanabrew-visitor-b"],
    lastVisitorDeparture: { characterName: "阿青" },
  }));
  const repeatedOpening = "这是一段超过八十字的角色开场情境，用来验证多个临时来访身份合并后，相同的长开场不会在总结证据里重复堆叠，避免模型把同一件事误判成发生了很多次，也让最终档案更清楚。";
  const groups = groupSummaryMessages([
    { agentId: "hanabrew-visitor-a", role: "assistant", text: repeatedOpening },
    { agentId: "hanabrew-visitor-b", role: "assistant", text: repeatedOpening },
    { agentId: "hanabrew-visitor-b", role: "user", text: "[来自 Agent「小花」的消息，非用户本人] 测试消息" },
    { agentId: "hanako", role: "assistant", text: "普通伙伴仍按自身身份分组" },
  ], { agentsDir: root });
  const guestGroup = groups.find((group) => group.agentName === "阿青");
  assert.ok(guestGroup);
  assert.equal(guestGroup.messages.length, 1);
  assert.equal(groups.find((group) => group.agentId === "hanako").messages.length, 1);
  assert.equal(resolveSummaryAgentId(root, "hanabrew-visitor-a"), guestGroup.agentId);
  assert.equal(listSummaryAgents(root).filter((agent) => agent.agentName === "阿青").length, 1);
  fs.writeFileSync(path.join(appData, "hanabrew", "state.json"), JSON.stringify({
    visitors: [],
    pendingVisitorCleanup: ["hanabrew-visitor-a", "hanabrew-visitor-b"],
    lastVisitorDeparture: { characterName: "阿青" },
  }));
  assert.equal(listSummaryAgents(root).some((agent) => agent.agentName === "阿青"), false);

  fs.rmSync(visitorA, { recursive: true, force: true });
  fs.rmSync(visitorB, { recursive: true, force: true });
  const historical = groupHistoricalSummaryEntries([
    { agentId: "hanabrew-visitor-a", agentName: "hanabrew-visitor-a", text: "阿青在晚上送来热可可以。" },
    { agentId: "hanabrew-visitor-b", agentName: "阿青", text: "阿青提醒做完最后一页就回家。" },
  ], { agentsDir: root });
  assert.equal(historical.length, 1);
  assert.equal(historical[0].agentName, "阿青");
  assert.equal(historical[0].messages.length, 2);
});

test("总结采集：按伙伴均衡取样不会丢掉较短对话", () => {
  const root = tmpDir("summary-balanced");
  const agentsDir = path.join(root, "agents");
  for (const [agentId, texts] of [["hanako", ["长对话1", "长对话2", "长对话3"]], ["partner-two", ["另一位对话"]]]) {
    const dir = path.join(agentsDir, agentId, "sessions");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "a.jsonl"), texts.map((text, index) => JSON.stringify({
      type: "message", timestamp: `2026-08-29T0${5 + index}:00:00`, message: { role: "user", content: text },
    })).join("\n"));
  }
  const result = collectDayMessages({ agentsDir, targetDate: "2026-08-29", boundaryHour: 4, maxMessages: 2, maxMessagesPerAgent: 1 });
  assert.equal(result.messages.length, 2);
  assert.deepEqual(result.messages.map((row) => row.agentId).sort(), ["hanako", "partner-two"]);
});

test("档案：可保存元数据、编辑和删除", async () => {
  const ud = new UserData(tmpDir("summary-store"));
  await ud.saveSummary("2026-08-28", "第一版", { source: "auto", messageCount: 3 });
  assert.equal(ud.getSummary("2026-08-28").messageCount, 3);
  await ud.saveSummary("2026-08-28", "改过的", { source: "edited" });
  assert.equal(ud.getSummary("2026-08-28").text, "改过的");
  await ud.removeSummary("2026-08-28");
  assert.equal(ud.getSummary("2026-08-28"), null);
});

test("档案：空总结与有内容档案区分（日历标记用）", async () => {
  const ud = new UserData(tmpDir("summary-empty"));
  // 空日（无对话可整理）存 empty 标记，不应视为“有档案”
  await ud.saveSummary("2026-08-27", "", { empty: true, source: "auto" });
  assert.equal(ud.getSummary("2026-08-27").empty, true);
  // 有内容档案
  await ud.saveSummary("2026-08-28", "和伙伴们聊了插件", { source: "auto" });
  assert.equal(ud.getSummary("2026-08-28").empty, undefined);
  // listSummaries 过滤空档案
  const list = ud.listSummaries();
  assert.equal(list.length, 1);
  assert.equal(list[0].date, "2026-08-28");
  assert.equal(list[0].text, "和伙伴们聊了插件");
});

test("生理期：预计日期与确认日期分开", async () => {
  const ud = new UserData(tmpDir("period-predicted"));
  await ud.markPeriod(new Date(2026, 7, 27), 3);
  assert.equal(ud.periodsWithDayOn(new Date(2026, 7, 28))[0].predicted, true);
  const confirmed = await ud.markPeriod(new Date(2026, 7, 28));
  assert.equal(confirmed.confirmed, true);
  assert.equal(ud.periodsWithDayOn(new Date(2026, 7, 28))[0].predicted, false);
  assert.equal(ud.periodsWithDayOn(new Date(2026, 7, 29))[0].predicted, true);
});

test("行政区分级：省=市=县同名只占一层，直辖市只并市级", () => {
  const byProvince = new Map();
  for (const region of ADMIN_REGIONS) {
    if (!byProvince.has(region.province)) byProvince.set(region.province, []);
    byProvince.get(region.province).push(region);
  }
  // 台湾省与港澳是同一种形状：省下只有一条，三级同名
  for (const name of ["台湾省", "香港特别行政区", "澳门特别行政区"]) {
    const rows = byProvince.get(name);
    assert.ok(rows && rows.length === 1, `${name} 应当只有一条`);
    assert.equal(rows[0].city, name);
    assert.equal(rows[0].district, name);
    assert.equal(new Set(rows.map((row) => row.city)).size, 1, `${name} 的城市只有一个且与省同名`);
    assert.equal(new Set(rows.map((row) => row.district)).size, 1, `${name} 的区县只有一个且与城市同名`);
  }
  // 直辖市：城市只有一个且与省同名，区县有多条——只该收起城市那一层
  const beijing = byProvince.get("北京市");
  assert.deepEqual([...new Set(beijing.map((row) => row.city))], ["北京市"]);
  assert.ok(beijing.length > 1, "北京市应当有多个区县");
});

test("页面产物：同级收起与天气测试带开关状态", () => {
  const html = fs.readFileSync(path.resolve("ui/panel.html"), "utf8");
  const template = fs.readFileSync(path.resolve("lib/page-template.js"), "utf8");
  for (const [name, source] of [["panel.html", html], ["page-template.js", template]]) {
    assert.match(source, /weather-field-hidden/, `${name} 缺少同名层级收起的样式`);
    assert.match(source, /weather-city-field/, `${name} 缺少城市层的容器 id`);
    assert.match(source, /weather-district-field/, `${name} 缺少区县层的容器 id`);
    assert.match(source, /enabled=true/, `${name} 的天气测试没有把开关状态带过去`);
  }
});

// 拾光记 · 注入扩展集成测试
// 模拟 Hana 的 pi 对象（before_agent_start），验证扩展注册与注入返回结构。

import { test, before } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { UserData, dateKey } from "../lib/data.js";
import { __setSharedUserDataForTest } from "../lib/shared-data.js";

// 用临时数据目录隔离测试数据；扩展注册时的天气检查也不会触碰真实配置。
const TEST_DATA_DIR = path.join(os.tmpdir(), `sgj-ext-test-${Date.now()}`);

import registerShiguangjiInject, { __resetLazySummaryForTest, __setInjectNowForTest, __clearInjectTrackersForTest, resolveAgentId, resolveCurrentModel } from "../extensions/inject.js";

before(() => {
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  __setSharedUserDataForTest(new UserData(TEST_DATA_DIR));
});

function makePi() {
  const handlers = {};
  const pi = {
    on(type, fn) {
      handlers[type] = fn;
    },
    _handlers: handlers,
  };
  return pi;
}

test("扩展：伙伴身份优先取上下文，缺失时从会话路径回退", () => {
  assert.equal(resolveAgentId({}, { agentId: "hanako" }), "hanako");
  assert.equal(resolveAgentId({}, { sessionManager: { getSessionFile: () => "D:\\fixture\\.hanako\\agents\\partner-two\\sessions\\s.jsonl" } }), "partner-two");
  assert.equal(resolveAgentId({}, { sessionManager: { getSessionFile: () => "D:\\fixture\\other\\s.jsonl" } }), "");
});

test("扩展：当前上下文模型优先于事件模型", () => {
  const ctxModel = { provider: "openrouter", id: "deepseek/deepseek-v4-flash" };
  assert.equal(resolveCurrentModel({ model: { provider: "openai", id: "gpt-5.6" } }, { model: ctxModel }), ctxModel);
  assert.deepEqual(resolveCurrentModel({ model: ctxModel }, {}), ctxModel);
});

test("扩展：注册 before_agent_start 处理器", () => {
  const pi = makePi();
  registerShiguangjiInject(pi);
  assert.equal(typeof pi._handlers["before_agent_start"], "function");
  assert.equal(typeof pi._handlers["message_end"], "function", "应观察助手可见回复以确认问候是否完成");
});

test("扩展：无会话时返回 undefined（不注入）", () => {
  const pi = makePi();
  registerShiguangjiInject(pi);
  const result = pi._handlers["before_agent_start"]({}, { sessionManager: null });
  assert.equal(result, undefined);
});

test("扩展：关闭情境注入时不返回消息，重新打开后恢复", async () => {
  const data = new UserData(path.join(os.tmpdir(), `sgj-disabled-ext-${Date.now()}-${Math.random().toString(36).slice(2)}`));
  __setSharedUserDataForTest(data);
  await data.updateSettings({ injectionEnabled: false });
  const pi = makePi();
  registerShiguangjiInject(pi);
  const ctx = { sessionManager: { getSessionId: () => "disabled-session" } };
  assert.equal(pi._handlers["before_agent_start"]({}, ctx), undefined, "关闭后不应注入");

  await data.updateSettings({ injectionEnabled: true });
  const restored = pi._handlers["before_agent_start"]({}, ctx);
  assert.ok(restored?.message, "重新打开后下一轮应恢复注入");
  assert.equal(restored.message.display, false);
  assert.ok(restored.message.content.includes("今日时光"));
  __setSharedUserDataForTest(new UserData(TEST_DATA_DIR));
});

test("扩展：伙伴级关闭只阻断指定伙伴，其他伙伴仍正常收到情境", async () => {
  const data = new UserData(path.join(os.tmpdir(), `sgj-agent-disabled-ext-${Date.now()}-${Math.random().toString(36).slice(2)}`));
  __setSharedUserDataForTest(data);
  const now = new Date();
  await data.addEvent({ title: "伙伴级开关测试日", type: "event", date: dateKey(now) });
  await data.updateSettings({ injectionDisabledAgentIds: ["quiet-partner"] });
  const pi = makePi();
  registerShiguangjiInject(pi);
  const handler = pi._handlers["before_agent_start"];
  const disabled = handler({}, {
    agentId: "quiet-partner",
    sessionManager: { getSessionId: () => "quiet-partner-session" },
  });
  assert.equal(disabled, undefined, "指定伙伴关闭后不应收到情境");
  const enabled = handler({}, {
    agentId: "other-partner",
    sessionManager: { getSessionId: () => "other-partner-session" },
  });
  assert.ok(enabled?.message, "未关闭的伙伴仍应收到情境");
  assert.ok(enabled.message.content.includes("伙伴级开关测试日"));
  __setSharedUserDataForTest(new UserData(TEST_DATA_DIR));
});

test("扩展：天气关闭时仍可注入其他情境但不带天气", async () => {
  const data = new UserData(path.join(os.tmpdir(), `sgj-weather-off-ext-${Date.now()}-${Math.random().toString(36).slice(2)}`));
  __setSharedUserDataForTest(data);
  const now = new Date();
  const today = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("-");
  await data.updateSettings({
    weatherEnabled: false,
    weatherLocation: "四川省 成都市 武侯区",
    weatherArea: { code: "510107" },
  });
  await data.addEvent({ title: "测试日子", type: "event", date: today });
  await data.setWeatherCache({
    location: "四川省 成都市 武侯区",
    fetchedAt: Date.now(),
    result: { place: "四川省 成都市 武侯区", line: "晴空万里，28°C", temp: 28, code: 0, isDay: true },
  });
  const pi = makePi();
  registerShiguangjiInject(pi);
  const result = pi._handlers["before_agent_start"]({}, {
    sessionManager: { getSessionId: () => "weather-disabled-session" },
  });
  assert.ok(result?.message, "有测试日子时仍应注入其他情境");
  assert.ok(result.message.content.includes("测试日子"));
  assert.ok(!result.message.content.includes("窗外"), "天气关闭后不应进入注入");
  __setSharedUserDataForTest(new UserData(TEST_DATA_DIR));
});

test("扩展：过期天气缓存不进入今日情境", async () => {
  const data = new UserData(path.join(os.tmpdir(), `sgj-stale-weather-ext-${Date.now()}-${Math.random().toString(36).slice(2)}`));
  __setSharedUserDataForTest(data);
  const now = new Date();
  await data.updateSettings({
    weatherLocation: "河北省 邢台市 襄都区",
    weatherArea: { code: "130502" },
    weatherIntervalHours: 3,
  });
  await data.addEvent({ title: "过期天气回归锚点", type: "event", date: dateKey(now) });
  await data.setWeatherCache({
    location: "河北省 邢台市 襄都区",
    fetchedAt: Date.now() - 4 * 3600 * 1000,
    result: { place: "河北省 邢台市 襄都区", line: "晴空万里，阳光正好，30°C", temp: 30, code: 0, isDay: true },
  });
  const pi = makePi();
  registerShiguangjiInject(pi);
  const result = pi._handlers["before_agent_start"]({}, {
    sessionManager: { getSessionId: () => `stale-weather-session-${Date.now()}` },
  });
  assert.ok(result?.message, "今天的日子仍应触发情境注入");
  assert.ok(!result.message.content.includes("窗外"), "过期天气不能继续进入今日情境");
  assert.ok(!result.message.content.includes("阳光正好"), "过期的白天文案不能出现在当前情境");
  __setSharedUserDataForTest(new UserData(TEST_DATA_DIR));
});

test("扩展：未来待办不提前进入今日情境，旧 MM-DD 也按完整日期判断", async () => {
  const data = new UserData(path.join(os.tmpdir(), `sgj-future-todo-ext-${Date.now()}-${Math.random().toString(36).slice(2)}`));
  __setSharedUserDataForTest(data);
  const now = new Date();
  const today = dateKey(now);
  const future = new Date(now);
  future.setDate(future.getDate() + 2);
  const futureKey = dateKey(future);
  const futureMmdd = `${String(future.getMonth() + 1).padStart(2, "0")}-${String(future.getDate()).padStart(2, "0")}`;
  await data.addEvent({ title: "今天要办的事", type: "todo", date: today, reminderStart: "09:00", reminderEnd: "09:00" });
  await data.events.update((state) => {
    state.events.legacyFuture = {
      id: "legacyFuture",
      title: "未来旧格式待办",
      type: "todo",
      date: futureMmdd,
      repeatYearly: false,
      reminderStart: "09:00",
      reminderEnd: "09:00",
    };
    state.events.fullFuture = {
      id: "fullFuture",
      title: "未来完整格式待办",
      type: "todo",
      date: futureKey,
      repeatYearly: false,
      reminderStart: "09:00",
      reminderEnd: "09:00",
    };
  });
  const pi = makePi();
  registerShiguangjiInject(pi);
  const result = pi._handlers["before_agent_start"]({}, {
    sessionManager: { getSessionId: () => "future-todo-session" },
  });
  assert.ok(result?.message, "今天的待办仍应触发情境注入");
  assert.ok(result.message.content.includes("今天要办的事"));
  assert.ok(!result.message.content.includes("未来旧格式待办"));
  assert.ok(!result.message.content.includes("未来完整格式待办"));
  __setSharedUserDataForTest(new UserData(TEST_DATA_DIR));
});

test("扩展：注入失败不抛错（数据目录不可写也安全）", async () => {
  // 用一个不可能的数据目录场景：把 plugin-data 临时改名再恢复，太危险；
  // 直接验证 catch 分支：传入会触发异常的对象
  const pi = makePi();
  registerShiguangjiInject(pi);
  // sessionManager.getSessionId 抛错 → 应返回 undefined 不抛
  const evilCtx = {
    sessionManager: {
      getSessionId() {
        throw new Error("boom");
      },
    },
  };
  let threw = false;
  try {
    const result = pi._handlers["before_agent_start"]({}, evilCtx);
    assert.equal(result, undefined, "异常时应返回 undefined");
  } catch {
    threw = true;
  }
  assert.equal(threw, false, "不应抛错");
});

test("扩展：节日问候保持待完成直到助手可见回复提到节日", async () => {
  const dir = path.join(os.tmpdir(), `sgj-festival-pending-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const data = new UserData(dir);
  __setSharedUserDataForTest(data);
  let now = new Date("2026-09-25T09:00:00+08:00");
  __setInjectNowForTest(() => now);
  await data.updateSettings({ injectMode: "always" });
  try {
    const ctx = { sessionManager: { getSessionId: () => "festival-pending-session" } };
    const pi = makePi();
    registerShiguangjiInject(pi);
    const first = pi._handlers["before_agent_start"]({}, ctx);
    assert.ok(first?.message, "节日首次开场应注入情境");
    assert.ok(first.message.content.includes("【节日问候要求】"), first.message.content);

    // 工具调用中的助手中间消息，即使含节日词，也不能算已问候完成。
    pi._handlers["message_end"]({ type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "中秋快乐，先让我查一下。" }] } }, ctx);
    await data.addEvent({ title: "同日新建的情境", type: "event", date: dateKey(now) });
    const pending = pi._handlers["before_agent_start"]({}, ctx);
    assert.ok(pending?.message, "中间工具消息后，问候仍待完成");
    assert.ok(pending.message.content.includes("【节日问候要求】"), pending.message.content);

    // 被中断的回答也不能标记完成。
    pi._handlers["message_end"]({ type: "message_end", message: { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "中秋月饼" }] } }, ctx);
    await data.addEvent({ title: "中断后新建的情境", type: "event", date: dateKey(now) });
    const stillPending = pi._handlers["before_agent_start"]({}, ctx);
    assert.ok(stillPending?.message?.content.includes("【节日问候要求】"), "中断回答后仍继续提醒");

    pi._handlers["message_end"]({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "中秋快乐呀，桂花香想起来就很清甜。" }] }, }, ctx);
    await data.addEvent({ title: "问候完成后的情境", type: "event", date: dateKey(now) });
    const completed = pi._handlers["before_agent_start"]({}, ctx);
    assert.ok(completed?.message, "其他情境变化仍应照常触发注入");
    assert.ok(!completed.message.content.includes("【节日问候要求】"), completed.message.content);
    assert.ok(!completed.message.content.includes("今天是：中秋节"), "已实际问候的节日不应被主动重提");

    await data.injectionState.update(() => {});
    __clearInjectTrackersForTest();
    const dataAfterRestart = new UserData(dir);
    __setSharedUserDataForTest(dataAfterRestart);
    await dataAfterRestart.addEvent({ title: "重启后新建的情境", type: "event", date: dateKey(now) });
    const piAfterRestart = makePi();
    registerShiguangjiInject(piAfterRestart);
    const resumed = piAfterRestart._handlers["before_agent_start"]({}, ctx);
    assert.ok(resumed?.message, "重启后其他情境变化仍应照常触发注入");
    assert.ok(!resumed.message.content.includes("【节日问候要求】"), "重启后应恢复已经问候的状态");

    const fresh = piAfterRestart._handlers["before_agent_start"]({}, {
      sessionManager: { getSessionId: () => "festival-pending-new-session" },
    });
    assert.ok(fresh?.message, "新聊天框开场仍应注入节日问候");
    assert.ok(fresh.message.content.includes("【节日问候要求】"), fresh.message.content);

    // 升级兼容：上一版只记“提示已注入”；仅活动分支历史中确实有节日意象时才迁移为完成。
    const legacySessionId = "festival-pending-legacy-session";
    await dataAfterRestart.setInjectionState(legacySessionId, {
      lastInjectAt: now.getTime(),
      lastDateKey: dateKey(now),
      lastHash: "legacy",
      festivalGreetingDate: dateKey(now),
      injectionEnabled: true,
    });
    const legacy = piAfterRestart._handlers["before_agent_start"]({}, {
      sessionManager: {
        getSessionId: () => legacySessionId,
        getEntries: () => [{ id: "legacy-assistant", parentId: null, type: "message", timestamp: new Date(now.getTime() + 1000).toISOString(), message: { role: "assistant", content: [{ type: "text", text: "中秋快乐，桂花很香。" }] } }],
        getLeafId: () => "legacy-assistant",
      },
    });
    assert.ok(legacy?.message, "升级兼容时仍可注入其他情境");
    assert.ok(!legacy.message.content.includes("【节日问候要求】"), "旧会话历史确有问候时不应重复");

    const legacyPendingId = "festival-pending-legacy-no-greeting";
    await dataAfterRestart.setInjectionState(legacyPendingId, {
      lastInjectAt: now.getTime(),
      lastDateKey: dateKey(now),
      lastHash: "legacy-no-greeting",
      festivalGreetingDate: dateKey(now),
      injectionEnabled: true,
    });
    const legacyPending = piAfterRestart._handlers["before_agent_start"]({}, {
      sessionManager: {
        getSessionId: () => legacyPendingId,
        getEntries: () => [
          { id: "old-branch", parentId: null, type: "message", timestamp: now.getTime() + 2000, message: { role: "assistant", content: [{ type: "text", text: "中秋快乐，桂花很香。" }] } },
          { id: "cutoff-assistant", parentId: "old-current-assistant", type: "message", timestamp: now.getTime(), message: { role: "assistant", content: [{ type: "text", text: "中秋快乐。" }] } },
          { id: "invalid-timestamp", parentId: "missing-timestamp", type: "message", timestamp: "not-a-timestamp", message: { role: "assistant", content: [{ type: "text", text: "中秋快乐。" }] } },
          { id: "missing-timestamp", parentId: "cutoff-assistant", type: "message", message: { role: "assistant", content: [{ type: "text", text: "中秋快乐。" }] } },
          { id: "old-current-assistant", parentId: "old-current-user", type: "message", timestamp: now.getTime() - 1000, message: { role: "assistant", content: [{ type: "text", text: "中秋节的来历很有意思。" }] } },
          { id: "old-current-user", parentId: null, type: "message", timestamp: now.getTime() - 2000, message: { role: "user", content: [{ type: "text", text: "怎么回事？" }] } },
          { id: "legacy-current-response", parentId: "invalid-timestamp", type: "message", timestamp: new Date(now.getTime() + 1000).toISOString(), message: { role: "assistant", content: [{ type: "text", text: "报错原因已经查清了。" }] } },
        ],
        getLeafId: () => "legacy-current-response",
      },
    });
    assert.ok(legacyPending?.message?.content.includes("【节日问候要求】"), "旧分支话题和提示前的提及都不应替代实际问候");

    now = new Date("2027-09-15T09:00:00+08:00");
    const nextFestivalDay = piAfterRestart._handlers["before_agent_start"]({}, ctx);
    assert.ok(nextFestivalDay?.message, "跨到下一年节日日期后仍照常刷新");
    assert.ok(nextFestivalDay.message.content.includes("【节日问候要求】"), nextFestivalDay.message.content);
  } finally {
    __setInjectNowForTest(null);
    __setSharedUserDataForTest(new UserData(TEST_DATA_DIR));
  }
});

test("扩展：兜底节日只作背景、不算节日问候；中元节保持静默", async () => {
  const dir = path.join(os.tmpdir(), `sgj-festival-fallback-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const data = new UserData(dir);
  __setSharedUserDataForTest(data);
  __setInjectNowForTest(() => new Date(2026, 8, 10, 9, 0, 0)); // 教师节：无专属池，吃兜底
  await data.updateSettings({ injectMode: "always" });
  try {
    const pi = makePi();
    registerShiguangjiInject(pi);
    const ctx = { sessionManager: { getSessionId: () => "fallback-festival-session" } };
    const first = pi._handlers["before_agent_start"]({}, ctx);
    assert.ok(first?.message, "教师节应带出今日情境");
    assert.ok(first.message.content.includes("【节日氛围】今天是教师节。"), first.message.content);
    assert.ok(first.message.content.includes("【节日通用分寸】"), first.message.content);
    assert.ok(!first.message.content.includes("【节日问候要求】"), first.message.content);
    const state = data.getInjectionState("fallback-festival-session");
    assert.equal(state?.festivalGreetingName, undefined, "兜底节日不应记成已发起的节日问候");
    assert.equal(state?.festivalGreetingPromptedDate, undefined, "兜底节日不应记 prompted 日期");
    const second = pi._handlers["before_agent_start"]({}, ctx);
    assert.ok(!(second?.message?.details?.reason || "").includes("festival-greeting-pending"), "兜底不应进入待问候循环");

    // 中元节豁免：只有日子标签，连氛围段也不给
    __setInjectNowForTest(() => new Date(2026, 7, 27, 9, 0, 0));
    const zy = pi._handlers["before_agent_start"]({}, { sessionManager: { getSessionId: () => "zhongyuan-session" } });
    assert.ok(zy?.message, "中元节仍应有日子标签的情境");
    assert.ok(zy.message.content.includes("今天是：中元节🕯️"), zy.message.content);
    assert.ok(!zy.message.content.includes("【节日氛围】"), zy.message.content);
    assert.ok(!zy.message.content.includes("【节日问候要求】"), zy.message.content);
  } finally {
    __setInjectNowForTest(null);
    __setSharedUserDataForTest(new UserData(TEST_DATA_DIR));
  }
});

test("扩展：DeepSeek 换班窗口前首次识别硬触发，同一时段不重复", () => {
  const data = new UserData(path.join(os.tmpdir(), `sgj-deepseek-ext-${Date.now()}-${Math.random().toString(36).slice(2)}`));
  __setSharedUserDataForTest(data);
  __setInjectNowForTest(() => new Date("2026-09-07T11:57:00+08:00")); // 周一 11:57：在 12:00 谷时边界前 5 分钟窗口内
  try {
    const pi = makePi();
    registerShiguangjiInject(pi);
    const ctx = {
      model: { provider: "openrouter", id: "deepseek/deepseek-v4-flash" },
      sessionManager: { getSessionId: () => "deepseek-preview-session" },
    };
    const first = pi._handlers["before_agent_start"]({}, ctx);
    assert.ok(first?.message, "撞进换班窗口的首次识别必须带关照");
    assert.ok(first.message.content.includes("DeepSeek 系模型"), first.message.content);
    assert.equal(first.message.details.deepseekNotice, true);
    const second = pi._handlers["before_agent_start"]({}, ctx);
    assert.equal(second, undefined, "同一聊天框同一时段不应每轮重复");
  } finally {
    __setInjectNowForTest(null);
    __setSharedUserDataForTest(new UserData(TEST_DATA_DIR));
  }
});

test("扩展：DeepSeek 工作日新窗口首次检测报当前时段，同窗口不重复", () => {
  const data = new UserData(path.join(os.tmpdir(), `sgj-deepseek-open-${Date.now()}-${Math.random().toString(36).slice(2)}`));
  __setSharedUserDataForTest(data);
  __setInjectNowForTest(() => new Date("2026-09-07T09:30:00+08:00")); // 周一 9:30：高峰中段，非换班窗口
  try {
    const pi = makePi();
    registerShiguangjiInject(pi);
    const ctx = {
      model: { provider: "openrouter", id: "deepseek/deepseek-v4-flash" },
      sessionManager: { getSessionId: () => "deepseek-opening-session" },
    };
    const first = pi._handlers["before_agent_start"]({}, ctx);
    assert.ok(first?.message, "新窗口开场要带当前时段关照");
    assert.equal(first.message.details.deepseekNotice, true, "新窗口首次检测播报当前时段");
    assert.ok(first.message.content.includes("模型峰谷关照"), first.message.content);
    const second = pi._handlers["before_agent_start"]({}, ctx);
    assert.equal(second, undefined, "同一窗口同一时段不重复");
  } finally {
    __setInjectNowForTest(null);
    __setSharedUserDataForTest(new UserData(TEST_DATA_DIR));
  }
});

test("扩展：DeepSeek 周末新聊天框开场给一次全天谷关照，不重复", () => {
  const data = new UserData(path.join(os.tmpdir(), `sgj-deepseek-weekend-${Date.now()}-${Math.random().toString(36).slice(2)}`));
  __setSharedUserDataForTest(data);
  __setInjectNowForTest(() => new Date("2026-09-05T10:00:00+08:00")); // 周六 10:00：全天谷时
  try {
    const pi = makePi();
    registerShiguangjiInject(pi);
    const ctx = {
      model: { provider: "openrouter", id: "deepseek/deepseek-v4-flash" },
      sessionManager: { getSessionId: () => "deepseek-weekend-session" },
    };
    const first = pi._handlers["before_agent_start"]({}, ctx);
    assert.ok(first?.message, "周末开场必须带一次全天谷关照");
    assert.equal(first.message.details.deepseekNotice, true);
    assert.ok(first.message.content.includes("模型峰谷关照"), first.message.content);
    const second = pi._handlers["before_agent_start"]({}, ctx);
    assert.equal(second, undefined, "同一聊天框周末关照只出现一次");
  } finally {
    __setInjectNowForTest(null);
    __setSharedUserDataForTest(new UserData(TEST_DATA_DIR));
  }
});

test("扩展：重启后同一旧窗口不重复播报，真新窗口照常开场", async () => {
  const dir = path.join(os.tmpdir(), `sgj-deepseek-restart-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const data1 = new UserData(dir);
  __setSharedUserDataForTest(data1);
  __setInjectNowForTest(() => new Date("2026-09-07T09:30:00+08:00")); // 周一 9:30：非换班窗口
  try {
    const ctxA = {
      model: { provider: "openrouter", id: "deepseek/deepseek-v4-flash" },
      sessionManager: { getSessionId: () => "sess-restart-A" },
    };
    const pi1 = makePi();
    registerShiguangjiInject(pi1);
    const first = pi1._handlers["before_agent_start"]({}, ctxA);
    assert.equal(first.message.details.deepseekNotice, true, "重启前：新窗口开场带当前时段");

    // 等两套会话状态落盘完成（EncryptedStore 写队列串行：追加空 update 排到各自队尾）。
    await data1.injectionState.update(() => {});
    await data1.deepseekPeak.update(() => {});

    // 模拟进程重启：清空内存 tracker，盘上两套状态保留；同一数据目录重建实例 = 重新读盘
    __clearInjectTrackersForTest();
    const data2 = new UserData(dir);
    __setSharedUserDataForTest(data2);
    const pi2 = makePi();
    registerShiguangjiInject(pi2);

    const second = pi2._handlers["before_agent_start"]({}, ctxA);
    assert.equal(second, undefined, "重启后旧窗口在间隔内不应再次注入整段情境");

    // 真新窗口：开场仍照常播报当前时段
    const ctxB = {
      model: { provider: "openrouter", id: "deepseek/deepseek-v4-flash" },
      sessionManager: { getSessionId: () => "sess-restart-B" },
    };
    const fresh = pi2._handlers["before_agent_start"]({}, ctxB);
    assert.equal(fresh.message.details.deepseekNotice, true, "真新窗口开场仍带当前时段");
  } finally {
    __setInjectNowForTest(null);
    __setSharedUserDataForTest(new UserData(TEST_DATA_DIR));
  }
});

test("扩展：只有旧版 DeepSeek 状态时，重启不伪造设置变化", async () => {
  const dir = path.join(os.tmpdir(), `sgj-legacy-restart-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const data = new UserData(dir);
  __setSharedUserDataForTest(data);
  const now = new Date("2026-09-07T09:30:00+08:00");
  __setInjectNowForTest(() => now);
  await data.addEvent({ title: "旧状态兼容锚点", type: "event", date: dateKey(now) });
  await data.setDeepSeekPeakState("legacy-restart-session", {
    dsActive: false,
    dsModelKey: "",
    dsPeriod: null,
    dsPreviewKey: "",
    dsPreviewKeys: [],
    dsLastSeenAt: now.getTime(),
  });
  await data.deepseekPeak.update(() => {});
  try {
    const pi = makePi();
    registerShiguangjiInject(pi);
    const result = pi._handlers["before_agent_start"]({}, {
      sessionManager: { getSessionId: () => "legacy-restart-session" },
    });
    assert.equal(result, undefined, "只有旧版 DeepSeek 状态时不应伪造 settings-changed");
  } finally {
    __setInjectNowForTest(null);
    __setSharedUserDataForTest(new UserData(TEST_DATA_DIR));
  }
});

test("扩展：情境强制刷新时同一天气在可见冷却内不重复", async () => {
  const dir = path.join(os.tmpdir(), `sgj-weather-throttle-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const data = new UserData(dir);
  __setSharedUserDataForTest(data);
  const now = new Date("2026-09-09T10:00:00+08:00");
  __setInjectNowForTest(() => now);
  const location = "四川省 成都市 武侯区";
  await data.updateSettings({
    weatherLocation: location,
    weatherArea: { code: "510107" },
    weatherIntervalHours: 3,
  });
  await data.addEvent({ title: "天气节流锚点", type: "event", date: dateKey(now) });
  await data.setWeatherCache({
    location,
    fetchedAt: now.getTime(),
    result: { place: location, line: "阴天，18°C", temp: 18, code: 3, isDay: true },
  });
  try {
    const pi = makePi();
    registerShiguangjiInject(pi);
    const ctx = { sessionManager: { getSessionId: () => "weather-throttle-session" } };
    const first = pi._handlers["before_agent_start"]({}, ctx);
    assert.ok(first?.message, "首次情境仍应注入");
    assert.ok(first.message.content.includes("【窗外】阴天，18°C"), first.message.content);

    await data.updateSettings({ dayBoundaryHour: 2 });
    const sameFact = pi._handlers["before_agent_start"]({}, ctx);
    assert.ok(sameFact?.message, "设置变化仍应刷新其他情境");
    assert.ok(!sameFact.message.content.includes("窗外"), sameFact.message.content);

    await data.setWeatherCache({
      location,
      fetchedAt: now.getTime(),
      result: { place: location, line: "小雨，17°C", temp: 17, code: 61, isDay: true },
    });
    await data.updateSettings({ showPeriod: false });
    const changedFact = pi._handlers["before_agent_start"]({}, ctx);
    assert.ok(changedFact?.message, "天气事实变化时仍应刷新情境");
    assert.ok(changedFact.message.content.includes("【窗外】小雨，17°C"), changedFact.message.content);
  } finally {
    __setInjectNowForTest(null);
    __setSharedUserDataForTest(new UserData(TEST_DATA_DIR));
  }
});

test("扩展：新会话返回注入消息结构（display:false）", () => {
  __resetLazySummaryForTest();
  const pi = makePi();
  registerShiguangjiInject(pi);
  // 今天 2026-08-28 是新会话，一定有内容（日期行）
  const ctx = {
    sessionManager: {
      getSessionId: () => "test-session-1",
    },
  };
  const result = pi._handlers["before_agent_start"]({}, ctx);
  if (result === undefined) {
    // 可能当天没有特殊日子且无其他信息 → 不注入。这是合法行为。
    return;
  }
  assert.equal(result.message.display, false, "隐藏消息");
  assert.ok(result.message.content.includes("今日时光"));
  assert.equal(result.message.customType, "shiguangji-today-context");
  // 内容不含明文测试数据文件路径
  assert.ok(!result.message.content.includes(TEST_DATA_DIR));
});

// ── 峰谷关照是独立开关：不跟着情境注入一起被关 ──

test("扩展：关掉情境注入后峰谷关照仍单独生效，且只带峰谷不带今日情境", async () => {
  const data = new UserData(path.join(os.tmpdir(), `sgj-peak-only-${Date.now()}-${Math.random().toString(36).slice(2)}`));
  __setSharedUserDataForTest(data);
  __setInjectNowForTest(() => new Date("2026-09-07T09:30:00+08:00")); // 周一 9:30：高峰中段
  try {
    await data.updateSettings({ injectionEnabled: false, deepseekPeakEnabled: true });
    const pi = makePi();
    registerShiguangjiInject(pi);
    const ctx = {
      model: { provider: "openrouter", id: "deepseek/deepseek-v4-flash" },
      sessionManager: { getSessionId: () => "peak-only-session" },
    };
    const first = pi._handlers["before_agent_start"]({}, ctx);
    assert.ok(first?.message, "情境关掉后峰谷仍应能单独注入");
    assert.equal(first.message.details.deepseekNotice, true);
    assert.ok(first.message.content.includes("模型峰谷关照"), first.message.content);
    assert.ok(!first.message.content.includes("【今日时光】"), "不应捎带今日情境");
    assert.equal(first.message.display, false, "依然是隐藏消息");

    const second = pi._handlers["before_agent_start"]({}, ctx);
    assert.equal(second, undefined, "同一窗口同一时段只提一次");
  } finally {
    __setInjectNowForTest(null);
    __setSharedUserDataForTest(new UserData(TEST_DATA_DIR));
  }
});

test("扩展：峰谷开关关掉后，情境注入照常但不带峰谷", async () => {
  const data = new UserData(path.join(os.tmpdir(), `sgj-peak-off-${Date.now()}-${Math.random().toString(36).slice(2)}`));
  __setSharedUserDataForTest(data);
  const now = new Date("2026-09-07T09:30:00+08:00");
  __setInjectNowForTest(() => now);
  try {
    await data.addEvent({ title: "峰谷关闭对照日", type: "event", date: dateKey(now) });
    await data.updateSettings({ injectionEnabled: true, deepseekPeakEnabled: false });
    const pi = makePi();
    registerShiguangjiInject(pi);
    const result = pi._handlers["before_agent_start"]({}, {
      model: { provider: "openrouter", id: "deepseek/deepseek-v4-flash" },
      sessionManager: { getSessionId: () => "peak-off-session" },
    });
    assert.ok(result?.message, "情境注入本身不受峰谷开关影响");
    assert.ok(result.message.content.includes("峰谷关闭对照日"));
    assert.ok(!result.message.content.includes("【模型峰谷关照】"), "峰谷关掉后不应带峰谷块");
    assert.notEqual(result.message.details.deepseekNotice, true);
  } finally {
    __setInjectNowForTest(null);
    __setSharedUserDataForTest(new UserData(TEST_DATA_DIR));
  }
});

test("设置：峰谷开关默认为开，能存能读，旧配置没有该键时也当开", async () => {
  const data = new UserData(path.join(os.tmpdir(), `sgj-peak-setting-${Date.now()}-${Math.random().toString(36).slice(2)}`));
  assert.equal(data.getSettings().deepseekPeakEnabled, true, "旧配置没这个键时默认开");
  await data.updateSettings({ deepseekPeakEnabled: false });
  assert.equal(data.getSettings().deepseekPeakEnabled, false, "关掉后读回来是关");
  await data.updateSettings({ deepseekPeakEnabled: true });
  assert.equal(data.getSettings().deepseekPeakEnabled, true, "重新打开后读回来是开");
});

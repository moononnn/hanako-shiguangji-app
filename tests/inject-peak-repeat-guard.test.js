// 拾光记 · 时段重复防护（试用）
// 峰谷关照只该说一轮，可模型会把上一轮自己说过的话接着往下念。
// 这里覆盖：开关关着什么都不做、上一轮真提过才补、上一轮没提不补、
// 只改本轮请求的投影（原数组不动）、末条不是 user 时不硬插。

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PERIOD_REPEAT_GUARD_TEXT,
  attachPeriodRepeatGuard,
  buildPeriodRepeatGuard,
  lastAssistantReplyText,
} from "../lib/inject-app.js";

function userMessage(text = "帮我看看这个报错") {
  return { role: "user", content: [{ type: "text", text }] };
}
function assistantMessage(text) {
  return { role: "assistant", content: [{ type: "text", text }] };
}
function toolResultMessage() {
  return { role: "tool", content: [{ type: "text", text: "{\"ok\":true}" }] };
}

// ── 开关 ────────────────────────────────────────────────

test("防护：开关关着，就算上一轮又提了时段也一个字不加", () => {
  const messages = [userMessage("看看"), assistantMessage("弄好了，这会儿是高峰期，费贵。"), userMessage("继续")];
  assert.equal(buildPeriodRepeatGuard(messages, { enabled: false }), "");
  assert.equal(buildPeriodRepeatGuard(messages), "", "不传开关按关处理");
});

test("防护：开关开着但上一轮没提时段，不补", () => {
  const messages = [userMessage("看看"), assistantMessage("C 盘清出来 3.03 GB。"), userMessage("继续")];
  assert.equal(buildPeriodRepeatGuard(messages, { enabled: true }), "");
});

// ── 命中 ────────────────────────────────────────────────

test("防护：上一轮又提了一次时段，补一句短禁令", () => {
  const messages = [
    userMessage("清理吧"),
    assistantMessage("清完了。这会儿是高峰期，模型费贵的档。"),
    userMessage("再看看"),
  ];
  assert.equal(buildPeriodRepeatGuard(messages, { enabled: true }), PERIOD_REPEAT_GUARD_TEXT);
});

test("防护：把「凌晨」「零点」这类也算重复，不靠时段全名", () => {
  for (const text of ["现在凌晨了，正好谷时段。", "剩下的活过了零点就是便宜时段。", "这会儿高峰期，费贵。"]) {
    const messages = [userMessage("看看"), assistantMessage(text), userMessage("继续")];
    assert.equal(buildPeriodRepeatGuard(messages, { enabled: true }), PERIOD_REPEAT_GUARD_TEXT, text);
  }
});

test("防护：禁令原文不出现可以被复读的时段名", () => {
  for (const word of ["峰谷", "谷时", "峰时", "高峰期", "凌晨", "零点"]) {
    assert.ok(!PERIOD_REPEAT_GUARD_TEXT.includes(word), `禁令里不该出现「${word}」`);
  }
});

test("防护：上一轮回复后面跟着工具结果，也能认出那条回复", () => {
  const messages = [
    userMessage("看看"),
    assistantMessage("这会儿是高峰期，费贵。"),
    toolResultMessage(),
    userMessage("继续"),
  ];
  assert.equal(lastAssistantReplyText(messages), "这会儿是高峰期，费贵。");
  assert.equal(buildPeriodRepeatGuard(messages, { enabled: true }), PERIOD_REPEAT_GUARD_TEXT);
});

test("防护：还没开过口（没有上一轮回复）时不补", () => {
  const messages = [userMessage("哈喽")];
  assert.equal(lastAssistantReplyText(messages), "");
  assert.equal(buildPeriodRepeatGuard(messages, { enabled: true }), "");
});

// ── 落地方式 ────────────────────────────────────────────

test("落地：禁令并进本轮最后一条用户消息的开头，原数组不动", () => {
  const messages = [userMessage("看看"), assistantMessage("这会儿是高峰期。"), userMessage("继续")];
  const snapshot = JSON.stringify(messages);
  const out = attachPeriodRepeatGuard(messages, PERIOD_REPEAT_GUARD_TEXT);
  assert.ok(Array.isArray(out));
  assert.equal(out.length, messages.length, "不新增消息，角色交替不被打断");
  assert.equal(out[2].content[0].text, PERIOD_REPEAT_GUARD_TEXT, "禁令排在最前面");
  assert.equal(out[2].content[1].text, "继续", "用户原话留着");
  assert.equal(JSON.stringify(messages), snapshot, "传进去的数组不能被改写，它还要拿去落盘");
});

test("落地：用户消息是纯字符串时也能挂", () => {
  const messages = [{ role: "user", content: "继续" }];
  const out = attachPeriodRepeatGuard(messages, "（提示）");
  assert.equal(out[0].content, "（提示）\n\n继续");
});

test("落地：末条不是用户消息（工具循环中途）就不插", () => {
  const messages = [userMessage("看看"), assistantMessage("干活"), toolResultMessage()];
  assert.equal(attachPeriodRepeatGuard(messages, "（提示）"), undefined);
});

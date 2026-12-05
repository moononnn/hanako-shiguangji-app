// 适配层测试的一层薄壳。
//
// 2026-12-05 起投递通道变了：宿主给 App 的 before-start 关掉了 message 通道
// （allowBeforeStartMessage: false，日志里那行 "message injection stripped"），
// 所以 before-start 只负责算好并登记，真正落地在 agent/pre-step —— 把文本并进
// 这一刻的消息投影，不写会话档案。
//
// 测试关心的还是「哪一轮带什么内容」，不是走哪条通道。所以这里在 before-start
// 之后补一次 pre-step，把落地的文本按老形状 { message: { content } } 交回去，
// 断言一行都不用改。

const PREFIX = "（以下是此刻的情境，供你自然地带进对话，不必逐条复述）\n";
const PROBE_TEXT = "○";

export function hookPreStepDelivery(hooks) {
  const beforeStart = hooks["agent/before-start"];
  const preStep = hooks["agent/pre-step"];
  if (typeof beforeStart !== "function" || typeof preStep !== "function") return hooks;

  hooks["agent/before-start"] = async (payload) => {
    const out = await beforeStart(payload);
    if (out?.message) return out;
    // 模拟宿主这一次请求的投影：最后一条是她刚说的那句话。
    const messages = [{ role: "user", content: PROBE_TEXT }];
    const decided = await preStep({ session: payload?.session, messages });
    const text = readDeliveredText(decided?.messages, messages);
    return text ? { message: { content: text } } : undefined;
  };
  return hooks;
}

function readDeliveredText(messages, original) {
  if (!Array.isArray(messages)) return "";
  const last = messages[messages.length - 1];
  // 没换过对象就说明这一轮什么都没插。
  if (!last || last === original[0]) return "";
  const content = typeof last.content === "string" ? last.content : "";
  if (!content.startsWith(PREFIX)) return "";
  return content.slice(PREFIX.length).replace(new RegExp(`\\n\\n${PROBE_TEXT}$`), "");
}

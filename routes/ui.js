// 拾光记 · 路由层（API + 页面）
// 提供：日历数据查询、事件增删改查、注入配置读写、每日总结投递/查询与后台恢复。
// 文件预算豁免：该文件集中注册同一页面的 API 与页面入口，拆分会增加路由状态交叉成本。

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { renderPage } from "../lib/page-template.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { UserData, dateKey, filterDueTodos, isTodoOverdue, normalizeCasualInjectionDisabledAgentIds, normalizeMoodDiscoveryMode } from "../lib/data.js";
import { configureSharedUserData, getSharedUserData } from "../lib/shared-data.js";
import { getBuiltinFestivals, isWorkday, getMonthFestivals } from "../lib/festivals.js";
import { getFestivalTheme, getFestivalThemeByKey } from "../lib/festival-themes.js";
import { ModelConfig } from "../lib/model-config/index.js";
import { buildInjectionText } from "../lib/inject.js";
import { probeLegacyMigration, runLegacyMigration } from "../lib/migrate-legacy.js";
import { notifyAutoSummaryPaused } from "../lib/external-notify.js";
import {
  configureWeatherNetwork,
  ensureWeatherFresh,
  getWeatherForInject,
  normalizeWeatherResult,
  resolveWeatherLocation,
  weatherCacheIsFresh,
  weatherCacheMatches,
} from "../lib/weather.js";
import {
  ADMIN_REGION_DATA_VERSION,
  formatAdministrativeRegion,
  getAdministrativeRegion,
  listAdministrativeRegions,
} from "../lib/administrative-divisions.js";
import {
  collectDayMessages,
  finishedLifeDayKey,
  formatMessagesForPrompt,
  groupHistoricalSummaryEntries,
  groupSummaryMessages,
  isUserFacingAgentId,
  lifeDayKey,
  listAllSessionFiles,
  listSummaryAgents,
  resolveSummaryAgentId,
  mergeSummaryGroups,
  normalizeBoundaryHour,
  readAgentDisplayName,
  isSyntheticSummaryText,
  sanitizeVisibleText,
  setSessionSource,
  balanceAndTrim,
  resolveDayMessages,
  extractMessageText,
} from "../lib/day-summary.js";
import { selectRecentSummaries } from "../lib/recent-summaries.js";
import {
  CODE_INJECTION_ITEMS,
  CODE_INJECT_MODES,
  VALID_CODE_INJECT_INTERVAL_HOURS,
  normalizeCodeInjectIntervalHours,
  normalizeCodeInjectMode,
  normalizeCodeInjectionDisabledAgentIds,
  normalizeCodeInjectionItems,
} from "../lib/code-mode.js";
import {
  MOODS,
  buildSignalAwareEvidence,
  findExplicitMoodSignals,
  findExplicitMoodSelfReports,
  makeAutoMood,
  makeManualMood,
  mergeMoodEntries,
  moodById,
  normalizeMoodId,
  parseMoodOutputWithDiagnostics,
  parseMoodReviewOutput,
  pickDayMood,
  segmentLabel,
  segmentOfHour,
  segmentOfTimestamp,
} from "../lib/mood.js";
import { readHanaUserName, resolveHanaUserName } from "../lib/user-name.js";
import { buildPartnerFallbackMood, findPartnerFortuneSignals, filterPartnerRows } from "../lib/partner-mood.js";
import {
  XINGJI_DEVIATION_LIKELY_DISTINCT_DAYS,
  XINGJI_DEVIATION_LIKELY_POSITIVES,
  XINGJI_DEVIATION_MIN_DISTINCT_DAYS,
  XINGJI_DEVIATION_MIN_POSITIVES,
  XINGJI_INJECT_MAX_ENTRIES,
  XINGJI_LIKELY_DISTINCT_DAYS,
  XINGJI_LIKELY_POSITIVES,
  XINGJI_MIN_DISTINCT_DAYS,
  XINGJI_MIN_POSITIVES,
  applyRollup,
  buildObservationPrompt,
  buildRollupPrompt,
  buildStyleProfiles,
  capEventList,
  evaluateEntry,
  findCharacterEvents,
  formatEventsForPrompt,
  formatGenericHabitsNote,
  isVisibleEntry,
  normalizeEntryKind,
  dominantRelation,
  resolveGenericHabits,
  parseObservationOutput,
  parseRollupOutput,
} from "../lib/xingji.js";
import { readAgentPersonaBaseline } from "../lib/xingji-agent.js";
import { moodLineSegmentForEntry, moodLineSegmentLabelForEntry } from "../lib/mood-line.js";
import { TodoReminderScheduler, getTodoReminderScheduler } from "../lib/todo-reminder-scheduler.js";
import { configureDebugLog, logInfo, logWarn, logError } from "../lib/debug-log.js";
import { Feedback } from "../lib/feedback/index.js";
import { getFocusCompanions, resolveFocusCompanion, fetchFocusAvatar, syncFocusCompanion } from "../lib/focus-companion.js";
import { getFocusReminderScheduler } from "../lib/focus-reminder-scheduler.js";
import { configureAgentCatalog, refreshAgentCatalog } from "../lib/agent-catalog.js";

// 反馈提交的目标仓库；App 更新由宿主应用市场管理。
const REPO = "moononnn/hanako-shiguangji-app";
const PLUGIN_NAME = "拾光记";


let mcInstance = null; // ModelConfig 实例（路由注册时创建，runDailySummary 复用）
let summaryTimer = null;
let activeSummaryJobPromise = null;
const summaryAttempts = new Map(); // date -> timestamp，失败时节流后可重试
let activePartnerMoodJobPromise = null; // 伙伴心情历史补档单飞锁
let partnerMoodSubmitQueue = Promise.resolve(); // 补档投递串行，防并发建任务
const PARTNER_MOOD_JOB_ACTIVE_STATUSES = new Set(["queued", "running"]);
const PARTNER_MOOD_BACKFILL_MAX_DATES = 31; // 与批量做册一致：一次最多 31 天
const SUMMARY_REVISION_SESSION_TTL_MS = 30 * 60 * 1000;
const SUMMARY_EVIDENCE_PRIMARY_CHARS = 8000;
const SUMMARY_EVIDENCE_FALLBACK_CHARS = 4000;
const summaryRevisionSessions = new Map();
const INJECT_INTERVAL_HOURS = new Set([0.5, 1, 4, 8]);
const MOOD_HARVEST_TERMINAL_STATUSES = new Set(["skipped", "completed"]);
// failed 不算终态：模型被劫持/审核拒/瞬时失败后，定时器要能再试。
// 自动整理失败后的冷却：第 1 次 10 分钟、第 2 次 30 分钟；到第 3 次直接暂停当天。
// 冷却表只列「还能再试」的档位，暂停阈值单独设，避免出现永远轮不到的更长档。
const AUTO_RETRY_COOLDOWN_MS = Object.freeze([
  10 * 60 * 1000,
  30 * 60 * 1000,
]);
const AUTO_RETRY_MAX_FAILURES = 3;
const AUTO_PREFLIGHT_MAX_TOKENS = 32;
const PARTNER_MOOD_PENDING_STATUSES = new Set(["failed", "running"]);

/** 第 N 次失败后等多久再试；返回 0 表示已到暂停阈值，这一轮不再安排下一次。 */
export function automaticRetryDelayMs(failureCount) {
  const count = Number.isFinite(Number(failureCount)) ? Math.max(1, Math.floor(Number(failureCount))) : 1;
  if (count >= AUTO_RETRY_MAX_FAILURES) return 0;
  return AUTO_RETRY_COOLDOWN_MS[count - 1];
}

export function makeAutomaticRetryPatch(previous = {}, { now = new Date(), error = "" } = {}) {
  const oldCount = Number(previous?.autoRetryCount);
  const count = Number.isFinite(oldCount) && oldCount >= 0 ? Math.floor(oldCount) + 1 : 1;
  const paused = count >= AUTO_RETRY_MAX_FAILURES;
  const at = now instanceof Date ? now : new Date(now);
  const base = Number.isNaN(at.getTime()) ? new Date() : at;
  return {
    autoRetryCount: count,
    autoRetryPaused: paused,
    autoNextRetryAt: paused ? "" : new Date(base.getTime() + automaticRetryDelayMs(count)).toISOString(),
    autoLastFailureAt: base.toISOString(),
    autoLastError: String(error || "").slice(0, 300),
  };
}

export function getAutomaticRetryGate(state, now = Date.now()) {
  const count = Number.isFinite(Number(state?.autoRetryCount))
    ? Math.max(0, Math.floor(Number(state.autoRetryCount)))
    : 0;
  if (state?.autoRetryPaused === true || count >= AUTO_RETRY_MAX_FAILURES) {
    return { blocked: true, reason: "paused", failureCount: count, nextRetryAt: "" };
  }
  const nextRetryAt = String(state?.autoNextRetryAt || "").trim();
  const nextMs = nextRetryAt ? Date.parse(nextRetryAt) : NaN;
  if (Number.isFinite(nextMs) && Number(now) < nextMs) {
    return { blocked: true, reason: "cooldown", failureCount: count, nextRetryAt };
  }
  // 兼容旧状态：没有退避字段时，沿用最近一次失败/中断的十分钟保护。
  if (!count && ["failed", "running"].includes(String(state?.status || ""))) {
    const attemptedMs = Date.parse(String(state?.attemptedAt || ""));
    if (Number.isFinite(attemptedMs) && Number(now) - attemptedMs < AUTO_RETRY_COOLDOWN_MS[0]) {
      return {
        blocked: true,
        reason: "legacy-cooldown",
        failureCount: 0,
        nextRetryAt: new Date(attemptedMs + AUTO_RETRY_COOLDOWN_MS[0]).toISOString(),
      };
    }
  }
  return { blocked: false, reason: "ready", failureCount: count, nextRetryAt: "" };
}

function friendlyDayLabel(day) {
  const raw = String(day || "").trim();
  const matched = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!matched) return raw || "上一天";
  return `${Number(matched[2])} 月 ${Number(matched[3])} 日`;
}

/**
 * 把自动整理的持久化状态翻成页面上能看懂的一条说明。
 * 只说事实（失败几次、还剩几分钟重试、今天是否停摆、伙伴链是否没补完），不替用户解释原因。
 * 返回 active:false 表示这天没有需要用户知道的事。
 */
export function describeAutomaticRetry(state, { day = "", partnerPending = false, now = Date.now() } = {}) {
  const source = state && typeof state === "object" ? state : {};
  const count = Number.isFinite(Number(source.autoRetryCount)) ? Math.max(0, Math.floor(Number(source.autoRetryCount))) : 0;
  const paused = source.autoRetryPaused === true || count >= AUTO_RETRY_MAX_FAILURES;
  const lastError = String(source.autoLastError || "").trim();
  const nextMs = source.autoNextRetryAt ? Date.parse(String(source.autoNextRetryAt)) : NaN;
  const waiting = Number.isFinite(nextMs) && nextMs > Number(now);
  const label = friendlyDayLabel(day);
  const reason = lastError ? `原因：${lastError}` : "";

  if (!count && !paused && !waiting && !partnerPending) {
    return { active: false, level: "idle", day, count: 0, paused: false, nextRetryAt: "", lastError: "", waitMinutes: 0, message: "" };
  }
  if (paused) {
    return {
      active: true,
      level: "paused",
      day,
      count,
      paused: true,
      nextRetryAt: "",
      lastError,
      waitMinutes: 0,
      message: `${label}的自动整理连续 ${count} 次没成功，今天不再自动重试了。${reason}`,
    };
  }
  if (waiting) {
    const waitMinutes = Math.max(1, Math.ceil((nextMs - Number(now)) / 60000));
    return {
      active: true,
      level: "cooldown",
      day,
      count,
      paused: false,
      nextRetryAt: new Date(nextMs).toISOString(),
      lastError,
      waitMinutes,
      message: `${label}的自动整理这次没成功，约 ${waitMinutes} 分钟后自动再试一次。${reason}`,
    };
  }
  return {
    active: true,
    level: "pending",
    day,
    count,
    paused: false,
    nextRetryAt: "",
    lastError,
    waitMinutes: 0,
    message: `${label}${partnerPending ? "还有伙伴的际遇线没整理完" : "还有没整理完的部分"}，稍后会自动再试一次。`,
  };
}

export function canClearAutomaticSummaryAttempt(result) {
  if (!result || result.ok !== true) return false;
  if (result.mood?.ok === false || result.partnerMood?.ok === false) return false;
  return !(Array.isArray(result.partnerMood?.results)
    && result.partnerMood.results.some((item) => item && item.ok === false));
}

function automaticRunError(result) {
  if (result?.error) return String(result.error);
  if (result?.mood?.ok === false) return `情绪发现：${result.mood.error || "模型调用失败"}`;
  if (result?.partnerMood?.ok === false) return `伙伴心情线：${result.partnerMood.error || "模型调用失败"}`;
  const failedPartner = Array.isArray(result?.partnerMood?.results)
    ? result.partnerMood.results.find((item) => item && item.ok === false)
    : null;
  if (failedPartner) return `伙伴心情线：${failedPartner.error || "模型调用失败"}`;
  return "自动整理未完成";
}

function listPendingPartnerMoodStates(data, day, settings) {
  if (!settings?.partnerMoodEnabled || normalizeMoodDiscoveryMode(settings.moodDiscoveryMode) === "off") return [];
  const selected = getSelectedSummaryAgentIds(settings);
  if (selected && selected.size === 0) return [];
  const states = typeof data.listPartnerMoodHarvestStates === "function"
    ? data.listPartnerMoodHarvestStates(day)
    : [];
  return states.filter((state) => PARTNER_MOOD_PENDING_STATUSES.has(String(state.status || ""))
    && (!selected || selected.has(state.agentId)));
}

function hasPendingPartnerMood(data, day, settings) {
  if (!settings?.partnerMoodEnabled || normalizeMoodDiscoveryMode(settings.moodDiscoveryMode) === "off") return false;
  const selected = getSelectedSummaryAgentIds(settings);
  if (selected && selected.size === 0) return false;
  return data.getMoodHarvestState(day)?.partnerPending === true
    || listPendingPartnerMoodStates(data, day, settings).length > 0;
}

function automaticRetryState(data, day, settings, state) {
  const pending = listPendingPartnerMoodStates(data, day, settings);
  if (!pending.length || Number(state?.autoRetryCount) > 0 || state?.autoNextRetryAt) return state;
  const attemptedMs = pending
    .map((item) => Date.parse(String(item.attemptedAt || "")))
    .filter(Number.isFinite)
    .sort((a, b) => b - a)[0];
  return Number.isFinite(attemptedMs)
    ? { ...(state || {}), status: "running", attemptedAt: new Date(attemptedMs).toISOString() }
    : state;
}

function hasAutomaticFailureHistory(data, day, settings) {
  const moodState = data.getMoodHarvestState(day);
  return ["failed", "running"].includes(String(moodState?.status || ""))
    || Number(moodState?.autoRetryCount) > 0
    || moodState?.autoRetryPaused === true
    || hasPendingPartnerMood(data, day, settings);
}

function automaticRunSettled(data, day, settings, result) {
  if (!canClearAutomaticSummaryAttempt(result)) return false;
  const moodEnabled = normalizeMoodDiscoveryMode(settings.moodDiscoveryMode) !== "off";
  if (moodEnabled && !isMoodHarvestTerminal(data.getMoodHarvestState(day))) return false;
  if (moodEnabled && hasPendingPartnerMood(data, day, settings)) return false;
  // 拾性没落下日级终态就不算跑完；但它自己的状态无论如何都会写，不会卡死自动链。
  if (settings.xingjiEnabled === true && data.getXingjiHarvestState(day, "__day__")?.status !== "completed") return false;
  const selected = getSelectedSummaryAgentIds(settings);
  const summarySelectionEmpty = !!(selected && selected.size === 0);
  const summaryReady = data.hasAgentSummary(day) && !hasStaleHanabrewSummary(day);
  const summarySettled = result.empty === true || result.skipped === true || summaryReady
    || !settings.autoSummary || summarySelectionEmpty;
  return summarySettled;
}

async function recordAutomaticFailure(data, day, error, ctx = null) {
  const previous = data.getMoodHarvestState(day) || {};
  let next = null;
  try {
    next = await data.updateMoodHarvestState(day, makeAutomaticRetryPatch(previous, { error }));
  } catch (e) {
    logWarn(`${day} 自动重试状态保存失败：${e?.message || e}`);
    return null;
  }
  notifyIfJustPaused(ctx, data, day, previous, next);
  return next;
}

export function isPausedState(state) {
  if (!state || typeof state !== "object") return false;
  if (state.autoRetryPaused === true) return true;
  const count = Number(state.autoRetryCount);
  return Number.isFinite(count) && count >= AUTO_RETRY_MAX_FAILURES;
}

/** 这一轮失败是否「刚刚」把它推到停摆：已在停摆里再失败不算。 */
export function isPausedTransition(previous, next) {
  return !isPausedState(previous) && isPausedState(next);
}

/**
 * 只在「这一轮失败把它推到停摆」的那一刻提醒一次。
 * 已经在停摆里再失败不重复打扰；借提个醒的弹窗说，没装或被静默就安静收场
 * （不重试、不报错——提醒是锦上添花，不能反噬整理主流程）。
 */
function notifyIfJustPaused(ctx, data, day, previous, next) {
  try {
    if (!isPausedTransition(previous, next)) return;
    let settings = {};
    try {
      settings = data.getSettings ? data.getSettings() : {};
    } catch {
      settings = {};
    }
    void notifyAutoSummaryPaused({ ctx, settings, day, state: next })
      .then((r) => {
        if (r?.ok) logInfo(`${day} 自动整理停摆，已借提个醒弹窗告知`);
        else if (r?.reason && r.reason !== "no-plugin") {
          logWarn(`${day} 停摆提醒未送达：${r.reason}${r.error ? `（${r.error}）` : ""}`);
        }
      })
      .catch(() => {});
  } catch (e) {
    logWarn(`${day} 停摆提醒派发失败：${e?.message || e}`);
  }
}

/** 有残留就返回一份清空退避的补丁；本来就没残留时返回 null，避免无意义写盘。 */
export function clearedAutomaticRetryPatch(state) {
  if (!state || typeof state !== "object") return null;
  const hasRetry = Number(state.autoRetryCount) > 0
    || state.autoRetryPaused === true
    || !!String(state.autoNextRetryAt || "").trim();
  if (!hasRetry) return null;
  return {
    autoRetryCount: 0,
    autoRetryPaused: false,
    autoNextRetryAt: "",
    autoLastFailureAt: "",
    autoLastError: "",
  };
}

async function clearAutomaticFailure(data, day) {
  const patch = clearedAutomaticRetryPatch(data.getMoodHarvestState(day));
  if (!patch) return null;
  try {
    return await data.updateMoodHarvestState(day, patch);
  } catch (e) {
    logWarn(`${day} 自动重试状态清理失败：${e?.message || e}`);
    return null;
  }
}

// ── 「关不掉思考」的模型档 ──
// 部分中转/兼容端点会忽略 thinking:{type:"disabled"}，模型照思考不误：小预算全被思考吃掉、
// 正文为空，只能靠重试给足预算救回。条件是硬证据（我们要了关闭思考，它还是想了），
// 观测到一次就记下这一个档，之后首轮直接给足，省掉那个注定空跑的回合。
const THINKING_UNSTOPPABLE_MAX_TOKENS = 8000;
const THINKING_UNSTOPPABLE_FIELD = "thinkingUnstoppable";

/** 当前模型档的键（provider/model）；跟随档没有具体档位，返回空串。 */
export function currentModelKey(settings = {}) {
  const source = String(settings?.modelSource || "agent");
  if (source === "custom") {
    const model = String(settings?.customModel?.model || "").trim();
    return model ? `custom/${model}` : "";
  }
  if (source !== "hana") return "";
  const providerId = String(settings?.hanaModel?.providerId || "").trim();
  const modelId = String(settings?.hanaModel?.modelId || "").trim();
  return providerId && modelId ? `${providerId}/${modelId}` : "";
}

/** 这个档是不是已经证实关不掉思考。 */
export function isThinkingUnstoppable(settings = {}, key = currentModelKey(settings)) {
  if (!key) return false;
  return Boolean(settings?.[THINKING_UNSTOPPABLE_FIELD]?.[key]);
}

/** 按需给预算：已知关不掉的档直接给足，其他档保持原来的小预算。 */
function summarySampleTokens(settings, baseTokens) {
  return isThinkingUnstoppable(settings) ? THINKING_UNSTOPPABLE_MAX_TOKENS : baseTokens;
}

/** 观测到「要了关闭思考、它还是想了」就记下这一个档；同一档只写一次。 */
async function recordThinkingUnstoppable(data, diagnostics) {
  try {
    if (!diagnostics?.reasoningDisabledButStillThinking) return;
    const settings = data.getSettings();
    const key = currentModelKey(settings);
    if (!key || isThinkingUnstoppable(settings, key)) return;
    await data.updateSettings({
      [THINKING_UNSTOPPABLE_FIELD]: {
        ...(settings[THINKING_UNSTOPPABLE_FIELD] || {}),
        [key]: {
          seenAt: new Date().toISOString(),
          evidence: `hadThinking=${diagnostics.hadThinking}, finishReason=${diagnostics.finishReason || "unknown"}`,
        },
      },
    });
    logWarn(`${key} 不支持关闭思考，已记下：之后整理直接给足预算`);
  } catch (e) {
    logWarn(`记录关不掉思考的模型失败：${e?.message || e}`);
  }
}

async function runAutomaticPreflight() {
  if (!mcInstance) throw new Error("插件路由未初始化");
  const raw = await mcInstance.sample([{ role: "user", content: "只回复 OK" }], {
    maxTokens: AUTO_PREFLIGHT_MAX_TOKENS,
    temperature: 0,
    timeoutMs: 20000,
    callPurpose: "summary-preflight",
    reasoningLevel: "off",
    retryOnEmpty: false,
  });
  if (!String(raw || "").trim()) throw new Error("自动重试前模型预检未返回可见正文");
  return String(raw).trim();
}

// 天气失败原因 -> 页面可读的短提示。宿主白名单拦截是最常见的一种（manifest 只放行已知域名）。
function weatherErrorHint(e) {
  const raw = String(e?.message || e || "").trim();
  if (!raw) return "";
  const blocked = raw.match(/host "([^"]+)" is not declared in manifest network\.allowedHosts/i);
  if (blocked) return `：天气域名 ${blocked[1]} 不在插件网络放行名单，请更新拾光记或检查 manifest`;
  return `：${raw.slice(0, 200)}`;
}

export function modelChannelErrorHint(error, source = "agent") {
  const raw = String(error?.message || error || "模型调用失败").trim();
  const knownFailure = /(模型未回复正文|未返回可见正文|空响应|no handler|timed?\s*out|timeout|超时)/i.test(raw)
    || isSummaryPromptSizeError(error);
  if (source !== "agent" || !knownFailure) {
    return raw;
  }
  const guide = "这通常是 Hana 的工具模型通道没有扛住这次长文本。可以去 Hana「设置 → 模型」把「工具模型」留空，让它回落到伙伴主对话模型；也可以在拾光记「设置 → 做册用的模型 → 从 Hana 模型列表选择」里改用已配置的模型，或切到「自定义 API」。";
  return raw.includes("工具模型通道") ? raw : `${raw}。${guide}`;
}

export function isSummaryPromptSizeError(error) {
  const raw = [error?.code, error?.message, error]
    .filter((value) => value !== undefined && value !== null)
    .map((value) => String(value))
    .join(" ");
  return /\b413\b|payload\s+too\s+large|request\s+entity\s+too\s+large|context.{0,24}(?:length|window|limit|exceed|too)|(?:too|exceed|maximum).{0,24}(?:tokens?|input|prompt)|prompt.{0,24}(?:too\s+long|length|limit)|输入.{0,10}(?:过长|超限)|上下文.{0,10}(?:过长|超限|限制)|请求体.{0,10}(?:过大|超限)/i.test(raw);
}

function isMoodHarvestTerminal(state) {
  return !!state && MOOD_HARVEST_TERMINAL_STATUSES.has(String(state.status || ""));
}

function cleanupSummaryRevisionSessions(now = Date.now()) {
  for (const [id, session] of summaryRevisionSessions.entries()) {
    if (!session || now - Number(session.lastActive || 0) > SUMMARY_REVISION_SESSION_TTL_MS) {
      summaryRevisionSessions.delete(id);
    }
  }
}

function getData() {
  return getSharedUserData();
}

const HANA_HOME = process.env.HANA_HOME || path.join(os.homedir(), ".hanako");
const AGENTS_DIR = path.join(HANA_HOME, "agents");

function requestAgentId(c) {
  const requestContext = c?.get?.("pluginRequestContext");
  const value = requestContext?.agentId || c?.req?.agentId || "";
  return String(value || "").trim();
}

function decorateSummaryEntries(entries) {
  return (Array.isArray(entries) ? entries : []).map((entry) => ({
    ...entry,
    agentName: entry.agentName || (entry.agentId ? readAgentDisplayName(AGENTS_DIR, entry.agentId) : "") || (entry.agentId || "未分类的一页"),
  }));
}

function summaryEntriesForDate(date) {
  return decorateSummaryEntries(getData().listSummaryEntries(date));
}

function normalizeSummaryAgentIds(value) {
  if (!Array.isArray(value)) return null;
  return [...new Set(value
    .map((id) => resolveSummaryAgentId(AGENTS_DIR, id))
    .filter(isUserFacingAgentId))];
}

function getSelectedSummaryAgentIds(settings) {
  const ids = normalizeSummaryAgentIds(settings?.summaryAgentIds);
  return ids ? new Set(ids) : null;
}

function getSummaryForAgentOrLegacy(date, agentId = "") {
  const entries = summaryEntriesForDate(date);
  const id = String(agentId || "").trim();
  if (id) return entries.find((entry) => entry.agentId === id) || null;
  return entries.find((entry) => entry.unclassified) || null;
}

// 注入配置的 store（给 model-config 用的最小契约）
function makeSettingsStore() {
  return {
    getConfig() {
      return getData().getSettings();
    },
    saveConfig(mutator) {
      const data = getData();
      const cfg = data.getSettings();
      mutator(cfg);
      // 返回持久化 Promise，模型配置保存接口要等密文真正落盘后再回成功。
      return data.updateSettings(cfg);
    },
  };
}

// 设置接口只返回页面需要的白名单字段；尤其不能把 custom/Hana 存量 Key 原样带回浏览器。
function publicSettings(s) {
  return {
    injectionEnabled: s.injectionEnabled !== false,
    injectionDisabledAgentIds: Array.isArray(s.injectionDisabledAgentIds) ? s.injectionDisabledAgentIds.map((id) => String(id)) : [],
    injectMode: s.injectMode,
    injectIntervalHours: s.injectIntervalHours,
    autoSummary: s.autoSummary,
    moodDiscoveryMode: normalizeMoodDiscoveryMode(s.moodDiscoveryMode),
    partnerMoodEnabled: s.partnerMoodEnabled === true,
    xingjiEnabled: s.xingjiEnabled === true,
    xingjiInjectionEnabled: s.xingjiInjectionEnabled === true,
    dayBoundaryHour: normalizeBoundaryHour(s.dayBoundaryHour),
    summaryAgentIds: normalizeSummaryAgentIds(s.summaryAgentIds),
    summaryAgents: listSummaryAgents(AGENTS_DIR),
    summaryShared: s.summaryShared === true,
    showPeriod: s.showPeriod !== false,
    festivalThemePreview: s.festivalThemePreview === "chunjie" ? "chunjie" : "",
    weatherEnabled: s.weatherEnabled !== false,
    weatherLocation: s.weatherLocation || "",
    weatherArea: resolveWeatherLocation(s).area || null,
    weatherIntervalHours: s.weatherIntervalHours || 3,
    weatherAlertEnabled: s.weatherAlertEnabled !== false,
    deepseekPeakEnabled: s.deepseekPeakEnabled !== false,
    // 闲聊窗口：默认关，打开后那边也会带今日情境。
    casualInjectionEnabled: s.casualInjectionEnabled === true,
    // 闲聊窗口里单独不带情境的伙伴（只有伙伴 ID）。
    casualInjectionDisabledAgentIds: normalizeCasualInjectionDisabledAgentIds(s.casualInjectionDisabledAgentIds),
    // Code 页那一套：总闸与项目清单（清单直接给页面渲染用）
    codeInjectionEnabled: s.codeInjectionEnabled !== false,
    codeInjectionItems: normalizeCodeInjectionItems(s.codeInjectionItems),
    codeInjectionItemOptions: CODE_INJECTION_ITEMS,
    // Code 页的频率：和聊天窗口同一套语义，只是各存各的值。
    codeInjectMode: normalizeCodeInjectMode(s.codeInjectMode),
    codeInjectIntervalHours: normalizeCodeInjectIntervalHours(s.codeInjectIntervalHours),
    // Code 页「单独关闭」名单：只有伙伴 ID，没有别的秘密。
    codeInjectionDisabledAgentIds: normalizeCodeInjectionDisabledAgentIds(s.codeInjectionDisabledAgentIds),
    // 当前模型档关不掉思考时，页面要提醒用户「消耗明显更多，建议换一个能关思考的档」。
    thinkingUnstoppable: isThinkingUnstoppable(s),
    thinkingModelKey: currentModelKey(s),
  };
}

// 旧的「按伙伴单独调」写过一张稀疏覆盖表（codeAgentSettings）：参数和界面都撤了，这里不再合并它。
// 旧客户端还提交这张表时直接拒收并请她刷新页面，绝不静默存成「已保存」。

const SUMMARY_JOB_MAX_DATES = 31;
const SUMMARY_JOB_ACTIVE_STATUSES = new Set(["queued", "running"]);
let summaryJobSubmitQueue = Promise.resolve();

function normalizeSummaryDates(value, boundaryHour) {
  const list = Array.isArray(value) ? value : [value];
  const latestFinished = finishedLifeDayKey(new Date(), boundaryHour);
  const dates = [...new Set(list.map((item) => String(item || "").trim()).filter(Boolean))].sort();
  if (!dates.length) return { error: "至少选一天" };
  if (dates.length > SUMMARY_JOB_MAX_DATES) return { error: `一次最多做 ${SUMMARY_JOB_MAX_DATES} 页` };
  for (const date of dates) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: `日期格式不对：${date}` };
    const parsed = new Date(`${date}T00:00:00`);
    if (Number.isNaN(parsed.getTime()) || dateKey(parsed) !== date) return { error: `日期无效：${date}` };
    if (date > latestFinished) return { error: `${date} 还没有结束，先选已经过去的日子` };
  }
  return { dates };
}

function decorateSummaryJob(job) {
  if (!job) return null;
  const dates = Array.isArray(job.dates) ? job.dates : [];
  const outcomes = Array.isArray(job.outcomes) ? job.outcomes : [];
  return {
    ...job,
    // done 只数真正做好的页（failed 不算），进度条和文案才能自洽。
    progress: { done: outcomes.filter((item) => item.status !== "failed").length, total: dates.length },
    failed: outcomes.filter((item) => item.status === "failed").length,
    // 做册全流程要一两分钟（每步都可能重试），界面只显示「正在准备」会让人以为卡住了。
    stage: job.status === "running" || job.status === "queued" ? currentSummaryStage : "",
  };
}

function findActiveSummaryJob(data) {
  return data.listSummaryJobs(50).find((job) => SUMMARY_JOB_ACTIVE_STATUSES.has(job.status)) || null;
}

// 做册当前停在哪个阶段：只给界面做体感反馈，不落盘。
// 同时只会有一项做册在跑（有锁），所以一个模块级变量就够。
let currentSummaryStage = "";

function setSummaryStage(text) {
  currentSummaryStage = String(text || "");
}

async function mergeRetryOutcomes(data, retryJobId) {
  const retryJob = data.getSummaryJob(retryJobId);
  if (!retryJob) return;
  const retryOf = String(retryJob.retryOf || "").trim();
  if (!retryOf) return;
  const parent = data.getSummaryJob(retryOf);
  if (!parent || !parent.id) return;
  const retried = new Map((Array.isArray(retryJob.outcomes) ? retryJob.outcomes : []).map((item) => [item.date, item]));
  const mergedOutcomes = (Array.isArray(parent.outcomes) ? parent.outcomes : []).map((item) => {
    return retried.has(item.date) ? { ...retried.get(item.date), retriedAt: new Date().toISOString() } : item;
  });
  const parentFailed = mergedOutcomes.filter((item) => item.status === "failed").length;
  await data.updateSummaryJob(retryOf, {
    outcomes: mergedOutcomes,
    status: parentFailed ? "completed_with_errors" : "completed",
    error: parentFailed ? `${parentFailed} 页没有做好，可以重新发起` : "",
    retryCount: Number(parent.retryCount || 0) + 1,
  });
  // 重试任务本身合并完就收尾：标记 merged，不再出现在进度卡列表里。
  await data.updateSummaryJob(retryJobId, { status: "merged", currentDate: "", error: "" });
}

function submitSummaryJob(ctx, dates, force, overrides = {}) {
  const task = summaryJobSubmitQueue.catch(() => {}).then(async () => {
    const data = getData();
    const active = findActiveSummaryJob(data);
    if (active) return { ok: false, error: "已经有一项做册在跑了，等它跑完就好", job: decorateSummaryJob(active) };
    const now = new Date().toISOString();
    const settings = data.getSettings();
    const job = {
      id: `summary-job-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
      dates,
      outcomes: [],
      status: "queued",
      currentDate: "",
      force: overrides.force !== undefined ? overrides.force : (force !== false),
      // 任务创建时固定总结范围，重启/等待期间修改设置不会改变这批日期的目标伙伴。
      summaryAgentIds: overrides.summaryAgentIds !== undefined
        ? overrides.summaryAgentIds
        : normalizeSummaryAgentIds(settings.summaryAgentIds),
      // 重试任务标记来源任务，完成后把新结果合回原任务。
      retryOf: overrides.retryOf || "",
      createdAt: now,
      updatedAt: now,
    };
    await data.createSummaryJob(job);
    startSummaryJob(ctx, job.id);
    return { ok: true, job: decorateSummaryJob(job) };
  });
  summaryJobSubmitQueue = task.catch(() => {});
  return task;
}

function normalizeSummaryOutput(value, userName) {
  const text = sanitizeVisibleText(value);
  const name = String(userName || "").trim();
  if (!text || !name || name === "用户") return text;
  return text.replace(/用户/g, () => name).replace(/\buser\b/gi, () => name);
}

export default function registerRoutes(app, ctx) {
  const sharedData = configureSharedUserData(ctx?.dataDir);
  configureDebugLog(ctx?.dataDir);
  // 路由这边也拿得到宿主总线：设置页读名单前能当场问宿主要最新的一遍。
  configureAgentCatalog(ctx);
  // 页面路由拿得到插件 ctx；把宿主网络能力交给扩展的后台天气刷新复用。
  const weatherFetcher = configureWeatherNetwork(ctx?.network);
  // 路由注册晚于扩展注册，而天气刷新器是在扩展注册时启动的——那一轮往往还拿不到网络能力，
  // 于是开机后的第一次刷新静默落空，「早上的第一句话」就赶不上天气。这里补上那一轮：
  // 网络刚就绪就先把天气拿到手，不等人的第一句话。
  if (typeof weatherFetcher === "function") {
    void ensureWeatherFresh({
      data: sharedData,
      onError: (e) => logWarn(`天气启动预热失败：${String(e?.message || e || "").slice(0, 200)}`),
      log: { info: logInfo, warn: logWarn },
    }).catch(() => {});
  }
  // 把 model-config 的日志接到插件自己的日志文件。
  // 它内部那条「模型未交付可见正文，准备同模型重试（hadThinking=…, finishReason=…）」走的
  // 是 ctx.log，默认只进宿主进程日志，出问题时查不到——而这条恰恰是判断「思考耗尽」还是
  // 「服务端真空」的唯一证据。诊断必须有落点。
  const summarizeErrorPart = (v) => (v?.message || (typeof v === "string" ? v : JSON.stringify(v)));
  const mcLogger = {
    info: (msg, ...rest) => logInfo(`[model] ${msg}${rest.length ? " " + rest.map(summarizeErrorPart).join(" ") : ""}`),
    warn: (msg, ...rest) => logWarn(`[model] ${msg}${rest.length ? " " + rest.map(summarizeErrorPart).join(" ") : ""}`),
    error: (msg, ...rest) => logError(`[model] ${msg}${rest.length ? " " + rest.map(summarizeErrorPart).join(" ") : ""}`),
  };
  const mc = new ModelConfig({ ctx: { ...ctx, log: mcLogger }, store: makeSettingsStore() });
  mcInstance = mc;
  // 这版直接回到三档模型契约：旧测试版可能留下的 Hana 地址/Key 只清理一次，
  // 以后 Hana 档永远只保存 provider/model，凭据从 Hana 运行时读取。
  mc.cleanupLegacyHanaCredentials().catch((error) => {
    ctx?.log?.warn?.("[拾光记] 清理旧 Hana 模型凭据失败：", error?.message || error);
  });

  // 真 App 使用主入口登记的唯一实例；无 App API 的旧测试桩保留兼容分支。
  const registeredReminder = getTodoReminderScheduler();
  if (!registeredReminder && ctx?.tasks) throw new Error("待办调度器必须由 App 主入口登记");
  const todoReminderScheduler = registeredReminder || new TodoReminderScheduler({ ctx, data: getData() });
  if (!registeredReminder) void todoReminderScheduler.start();
  const syncReminder = async (event, removedId = "") => {
    try {
      const result = await todoReminderScheduler.eventChanged(event, removedId);
      if (result === false) throw new Error("调度器未就绪");
      return "";
    } catch (error) {
      logWarn(`记录已保存，提醒计划未同步：${error?.message || error}`);
      return `${event ? "记录已保存，但到点提醒还没接通" : "记录已删除，但旧提醒安排尚未确认清理完成"}。请在「设置 → 应用 → 应用权限 → 拾光记」检查「管理后台任务」和「显示系统通知」。`;
    }
  };
  const withReminderState = event => {
    if (event.type !== "todo") return event;
    const state = getData().getTodoReminder(event.seriesId || event.id);
    return { ...event, reminderState: state ? { status: state.status, notificationState: state.notificationState,
      hasError: !!state.lastError, planState: state.planState } : null };
  };
  const focusReminderChange = async (action, focusId, active = null) => {
    const scheduler = getFocusReminderScheduler();
    if (!scheduler) return "";
    try {
      const scheduled = action === "schedule" ? await scheduler.schedule(active) : await scheduler.cancel(focusId);
      if (scheduled === false) throw new Error("宿主没有确认专注提醒任务状态");
      return "";
    } catch (error) {
      logWarn(`专注后台提醒安排失败：${error?.message || error}`);
      return "这段专注已开始，但后台结束提醒暂时没安排；请保持拾光记运行，或稍后重新打开专注页。";
    }
  };
  const buildFocusPayload = async (data, now = new Date()) => {
    const scheduler = getFocusReminderScheduler();
    const before = data.focusStore.read()?.active || null;
    const snapshot = await data.getFocusSnapshot(now);
    if (scheduler) await scheduler.reconcileTransition(before, snapshot.active);
    const taskOptions = data.eventsOnDate(now)
      .filter(event => event.type === "todo" && !event.done)
      .map(event => ({ id: event.id, title: event.title, date: event.date }));
    const companionOptions = await getFocusCompanions(ctx);
    return { ok: true, ...snapshot, taskOptions, companionOptions };
  };

  // 旧数据迁移（幂等）：启动时跑一次，把手写「生理期第N天」规范成周期记录
  // 不阻塞启动，失败也不影响主流程
  Promise.resolve()
    .then(() => getData().migrateLegacyPeriods())
    .then((r) => {
      if (r.migrated > 0 || r.uncertain > 0) {
        const msg = `${r.migrated} 条已修复，${r.uncertain} 条待确认`;
        ctx?.log?.info?.(`[拾光记] 旧数据迁移：${msg}`);
        logInfo("旧数据迁移：", msg);
      }
    })
    .catch((e) => {
      const msg = e?.message || e;
      ctx?.log?.warn?.("[拾光记] 旧数据迁移失败（不影响使用）:", msg);
      logWarn("旧数据迁移失败（不影响使用）:", msg);
    });

  // ── 专注计时 API ──
  app.get("/api/focus", async (c) => {
    try { return c.json(await buildFocusPayload(getData())); }
    catch (error) { return c.json({ ok: false, error: error?.message || "专注记录暂时读不到" }); }
  });

  app.post("/api/focus/favorites/add", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    try {
      const data = getData();
      const favoriteGoals = await data.addFavoriteFocusGoal(body.title, body.focusConfig);
      return c.json({ ok: true, favoriteGoals, favoriteGoalConfigs: data.listFavoriteFocusGoalConfigs() });
    } catch (error) { return c.json({ ok: false, error: error?.message || "常用目标没能保存" }); }
  });

  app.post("/api/focus/favorites/select", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    try {
      const selected = await getData().selectFavoriteFocusGoal(body.title);
      return c.json({ ok: true, ...selected });
    } catch (error) { return c.json({ ok: false, error: error?.message || "常用目标配置没能读取" }); }
  });

  app.post("/api/focus/settings", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    try {
      const saved = await getData().saveFocusSettings(body.focusConfig, body.favoriteGoalTitle);
      return c.json({ ok: true, ...saved });
    } catch (error) { return c.json({ ok: false, error: error?.message || "专注设置没能保存" }); }
  });

  app.post("/api/focus/favorites/remove", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    try {
      const data = getData();
      const favoriteGoals = await data.removeFavoriteFocusGoal(body.title);
      return c.json({ ok: true, favoriteGoals, favoriteGoalConfigs: data.listFavoriteFocusGoalConfigs() });
    } catch (error) { return c.json({ ok: false, error: error?.message || "常用目标没能移除" }); }
  });

  app.post("/api/focus/start", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    try {
      const data = getData();
      // 不选伙伴就是自己专注，不查茶话会、不发同步；选了却联系不上或已失效就明确失败，不降级。
      const companion = await resolveFocusCompanion(ctx, body.companionId);
      if (!body.taskId && !String(body.taskTitle || '').trim()) throw new Error('写下这次想专注做什么');
      const startReminderScheduler = getFocusReminderScheduler();
      if (startReminderScheduler) {
        try { await startReminderScheduler.advanceAndNotify(); }
        catch (error) { logWarn(`开始新专注前的阶段协调失败：${error?.message || error}`); }
      }
      await data.startFocusSession({ taskId: body.taskId, taskTitle: body.taskTitle, companionId: companion.companionId,
        companionName: companion.companionName, focusMinutes: body.focusMinutes, breakMinutes: body.breakMinutes,
        shortBreakMinutes: body.shortBreakMinutes, totalRounds: body.totalRounds,
        longBreakEvery: body.longBreakEvery, longBreakMinutes: body.longBreakMinutes,
        focusConfig: body.focusConfig, favoriteGoalTitle: body.favoriteGoalTitle, skipAdvance: !!startReminderScheduler });
      const active = data.focusStore.read()?.active;
      const reminderWarning = await focusReminderChange("schedule", active?.id, active);
      const startReminderShown = startReminderScheduler ? await startReminderScheduler.notifyFocusStarted(active) : false;
      const startReminderWarning = startReminderShown ? "" : "这一轮已开始，但系统开始提醒暂未确认送达。";
      const companionWarning = companion.companionId ? await syncFocusCompanion(ctx) : '';
      const warning = [reminderWarning, startReminderWarning, companionWarning].filter(Boolean).join(" ");
      return c.json({ ...(await buildFocusPayload(data)), warning });
    } catch (error) { return c.json({ ok: false, error: error?.message || "没能开始专注" }); }
  });

  app.post("/api/focus/pause", async (c) => {
    try {
      const data = getData();
      const focusId = data.focusStore.read()?.active?.id;
      const paused = await data.pauseFocusSession();
      const reminderWarning = await focusReminderChange("cancel", focusId);
      const companionWarning = paused?.companionId ? await syncFocusCompanion(ctx) : '';
      const warning = [reminderWarning, companionWarning].filter(Boolean).join(" ");
      return c.json({ ...(await buildFocusPayload(data)), warning });
    } catch (error) { return c.json({ ok: false, error: error?.message || "没能暂停" }); }
  });

  app.post("/api/focus/resume", async (c) => {
    try {
      const data = getData();
      const resumed = await data.resumeFocusSession();
      const reminderWarning = await focusReminderChange("schedule", resumed?.id, resumed);
      const companionWarning = resumed?.companionId ? await syncFocusCompanion(ctx) : '';
      const warning = [reminderWarning, companionWarning].filter(Boolean).join(" ");
      return c.json({ ...(await buildFocusPayload(data)), warning });
    } catch (error) { return c.json({ ok: false, error: error?.message || "没能继续" }); }
  });

  // 结算前那一段是谁陪的。必须读 raw active：getFocusSnapshot 会先 advance，
  // 恰到点的那段会被先转成休息（endFocusSession 再走就成了结束休息、session 为空），
  // 休息也过界时更是直接把 active 清成 null。focusStore.read() 是缓存读，不结算也不改状态。
  const rawActiveCompanion = data => String(data.focusStore.read()?.active?.companionId || "");

  app.post("/api/focus/end", async (c) => {
    try {
      const data = getData();
      const active = data.focusStore.read()?.active;
      const companionId = rawActiveCompanion(data);
      const result = await data.endFocusSession();
      const completedFocus = result?.session?.status === "completed" ? result.session
        : active?.phase === "break" ? data.listFocusSessions().find(row => row.id === active.id && row.status === "completed") : null;
      const focusScheduler = getFocusReminderScheduler();
      if (completedFocus && focusScheduler) await focusScheduler.notifyCompletedSession(completedFocus);
      const reminderWarning = await focusReminderChange("cancel", active?.id);
      // 到点的那段会带回同一条 completed 记录，结束休息的 session 为空，靠结算前那一段认伙伴。
      const watching = result?.session?.companionId || companionId;
      const companionWarning = watching ? await syncFocusCompanion(ctx) : '';
      const warning = [reminderWarning, companionWarning].filter(Boolean).join(" ");
      return c.json({ ...(await buildFocusPayload(data)), ended: result, warning });
    } catch (error) { return c.json({ ok: false, error: error?.message || "没能结束这段计时" }); }
  });

  app.post("/api/focus/cancel", async (c) => {
    try {
      const data = getData();
      // 取消只回传 cancelled/completed，伙伴同样只能从结算前那一段认（理由同 end）。
      const active = data.focusStore.read()?.active;
      const companionId = rawActiveCompanion(data);
      const result = await data.cancelFocusSession();
      const completedFocus = result?.completed || active?.phase === "break"
        ? data.listFocusSessions().find(row => row.id === active?.id && row.status === "completed") : null;
      const focusScheduler = getFocusReminderScheduler();
      if (completedFocus && focusScheduler) await focusScheduler.notifyCompletedSession(completedFocus);
      const reminderWarning = await focusReminderChange("cancel", active?.id);
      const companionWarning = companionId ? await syncFocusCompanion(ctx) : '';
      const warning = [reminderWarning, companionWarning].filter(Boolean).join(" ");
      return c.json({ ...(await buildFocusPayload(data)), ...result, warning });
    } catch (error) { return c.json({ ok: false, error: error?.message || "没能取消计时" }); }
  });

  app.post("/api/focus/advance", async (c) => {
    try { return c.json(await buildFocusPayload(getData())); }
    catch (error) { return c.json({ ok: false, error: error?.message || "专注计时暂时没更新" }); }
  });

  // 伙伴头像代理：茶话会按它自己已有的规则给字节，这里只回图，编号过不了茶话会那关就 404。
  // 获权图不进 HTTP 缓存（客户端自己管 blob 生命周期）；报错只给通用文案，不把异常路径传出去。
  // 页面侧要用 App 凭证走 apiFetch 取 blob（不能用 <img src>，带不上 surface session 头）。
  app.get("/api/focus/avatar/:id", async (c) => {
    try {
      const avatar = await fetchFocusAvatar(ctx, c.req.param("id"));
      if (!avatar) return c.json({ ok: false, error: "没有头像" }, 404);
      return c.body(avatar.bytes, 200, { "Content-Type": avatar.contentType, "Cache-Control": "no-store" });
    } catch (error) {
      logWarn(`陪读头像代理失败：${error?.message || error}`);
      return c.json({ ok: false, error: "头像暂时读不到" }, 500);
    }
  });

  // ── 事件 API ──
  app.get("/api/events", async (c) => {
    const data = getData();
    return c.json({ ok: true, events: data.listEvents() });
  });

  app.get("/api/events/:date", async (c) => {
    const data = getData();
    const date = c.req.param("date");
    const d = new Date(date + "T00:00:00");
    if (isNaN(d.getTime())) return c.json({ ok: false, error: "日期格式不对" });
    const dk = dateKey(d);
    try {
      const before = data.focusStore.read()?.active || null;
      const active = await data.advanceFocusSession(new Date());
      const scheduler = getFocusReminderScheduler();
      if (scheduler) await scheduler.reconcileTransition(before, active);
    } catch (error) { logWarn(`专注计时结算失败：${error?.message || error}`); }
    const builtin = getBuiltinFestivals(d);
    // period 单独走 periods，避免开始日同时出现在 userEvents 和 periods 里。
    const userEvents = data.eventsOnDate(d).filter((e) => e.type !== "period").map(withReminderState);
    const periods = data.periodsWithDayOn(d);
    // 前一天是否在生理期内（已确认）：用于详情面板显示「今天也是生理期」延续按钮
    const prevD = new Date(d);
    prevD.setDate(prevD.getDate() - 1);
    const prevPeriods = data.periodsWithDayOn(prevD);
    // 档案：按伙伴展开；旧版混合总结作为未分类档案保留。
    const summaries = summaryEntriesForDate(dk);
    const summary = summaries.length === 1 ? summaries[0] : null;
    const settings = data.getSettings();
    const boundary = normalizeBoundaryHour(settings.dayBoundaryHour);
    const now = new Date();
    const currentLifeDay = lifeDayKey(now, boundary);
    const finishedLimit = finishedLifeDayKey(now, boundary);
    const hasSummary = summaries.some((entry) => UserData.isUsableSummary(entry));
    const canSummary = dk <= finishedLimit && !hasSummary;
    const isPastLifeDay = dk < currentLifeDay;
    const workday = isWorkday(d);
    const todayDate = new Date();
    const today = dateKey(todayDate);
    const overdueTodos = dk === today
      ? filterDueTodos(data.listEvents(), todayDate).filter((e) => isTodoOverdue(e, todayDate))
      : [];
    const weatherCache = dk === today ? data.getWeatherCache() : null;
    const weather = dk === today && settings.weatherEnabled !== false &&
      weatherCacheMatches(weatherCache, settings) && weatherCacheIsFresh(weatherCache, settings, todayDate)
      ? normalizeWeatherResult(weatherCache.result, todayDate)
      : null;
    return c.json({
      ok: true,
      day: {
        builtin,
        // 节日换肤：只在当天给。翻历史日期不换，否则页面颜色会随着翻日历乱跳。
        // 设置里选了「春节（预览）」就强制预览那一个节日，方便平时就能看到效果。
        festivalTheme: dk === today
          ? (settings.festivalThemePreview === "chunjie"
            ? getFestivalThemeByKey("chunjie")
            : getFestivalTheme(d))
          : null,
        userEvents,
        periods: periods.map((p) => ({ ...p.event, day: p.day, predicted: p.predicted })),
        prevPeriods: prevPeriods.map((p) => ({ ...p.event, day: p.day, predicted: p.predicted })),
        summary: summary && UserData.isUsableSummary(summary) ? summary : null,
        summaries,
        canSummary,
        isPastLifeDay,
        canAddTodo: !isPastLifeDay,
        overdueTodos,
        weather,
        workday,
        // 这一天的心情记录（时间线回看；今日卡随手记也走这里刷新）
        moods: moodEntriesForDate(dk),
        moodMeta: MOODS,
        // 专注账本只回给拾光记页面展示，不进入助手情境和公开快照。
        focusSessions: data.listFocusSessions(dk),
        focusGroups: data.listFocusGroups(dk),
      },
    });
  });

  app.post("/api/events", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    try {
      const ev = await getData().addEvent(body);
      const reminderWarning = await syncReminder(ev);
      return c.json({ ok: true, event: ev, reminderWarning });
    } catch (e) {
      return c.json({ ok: false, error: e.message });
    }
  });

  app.put("/api/events/:id", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    try {
      const ev = await getData().updateEvent(c.req.param("id"), body);
      const reminderWarning = await syncReminder(ev);
      return c.json({ ok: true, event: ev, reminderWarning });
    } catch (e) {
      return c.json({ ok: false, error: e.message });
    }
  });

  app.delete("/api/events/:id", async (c) => {
    const id = c.req.param("id");
    try {
      await getData().removeEvent(id);
      const reminderWarning = await syncReminder(null, id);
      return c.json({ ok: true, reminderWarning });
    } catch (e) {
      return c.json({ ok: false, error: e.message });
    }
  });

  app.post("/api/events/:id/reminder/retry", async (c) => {
    const event = getData().getEvent(c.req.param("id"));
    if (!event || event.type !== "todo" || event.done) return c.json({ ok: false, error: "没有可重试的待办提醒" });
    try {
      await todoReminderScheduler.retryNotification(event);
      return c.json({ ok: true });
    } catch (error) { return c.json({ ok: false, error: "还没确认安排成功，原提醒状态已保留。可以稍后重试，并检查「管理后台任务」和「显示系统通知」权限" }); }
  });

  // 待办勾选完成
  app.post("/api/events/:id/toggle", async (c) => {
    try {
      const ev = await getData().toggleTodo(c.req.param("id"));
      if (!ev) return c.json({ ok: false, error: "找不到这条待办" });
      const reminderWarning = await syncReminder(ev);
      return c.json({ ok: true, event: ev, reminderWarning });
    } catch (e) {
      return c.json({ ok: false, error: e.message });
    }
  });

  // 门厅里一次整理某组周期待办：只勾到昨天，今天的计划仍留着；不修改重复规则。
  app.post("/api/todos/complete-overdue", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    try {
      const result = await getData().completeRecurringOverdue(body.seriesId, new Date());
      if (result.count) {
        const event = getData().getEvent(body.seriesId);
        if (event) await syncReminder(event);
      }
      return c.json({ ok: true, count: result.count });
    } catch (e) {
      return c.json({ ok: false, error: e.message });
    }
  });

  // 生理期快捷记录：以某天为开始日标记（POST），或移除某天标记（DELETE）
  app.post("/api/periods", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    try {
      const date = body.date; // YYYY-MM-DD，开始日
      const d = new Date(date + "T00:00:00");
      if (isNaN(d.getTime())) return c.json({ ok: false, error: "日期格式不对" });
      const duration = Math.max(1, parseInt(body.duration, 10) || 5);
      const r = await getData().markPeriod(d, duration);
      return c.json({ ok: true, ...r });
    } catch (e) {
      return c.json({ ok: false, error: e.message });
    }
  });

  app.delete("/api/periods", async (c) => {
    try {
      const url = new URL(c.req.url, "http://localhost");
      const date = url.searchParams.get("date");
      const d = new Date(date + "T00:00:00");
      if (isNaN(d.getTime())) return c.json({ ok: false, error: "日期格式不对" });
      const changed = await getData().unmarkPeriodDay(d);
      return c.json({ ok: true, changed });
    } catch (e) {
      return c.json({ ok: false, error: e.message });
    }
  });

  // 生理期结束确认（「今天结束了」语义）：截断或确认周期到此为止，不删已记的天
  app.post("/api/periods/end", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    try {
      const date = body.date; // YYYY-MM-DD，结束确认日（通常是今天）
      const d = new Date(date + "T00:00:00");
      if (isNaN(d.getTime())) return c.json({ ok: false, error: "日期格式不对" });
      const r = await getData().endPeriodOn(d);
      return c.json({ ok: true, ...r });
    } catch (e) {
      return c.json({ ok: false, error: e.message });
    }
  });

  // 旧数据迁移（幂等）：识别手写「生理期第N天」→ 规范周期
  app.post("/api/migrate-periods", async (c) => {
    try {
      const r = await getData().migrateLegacyPeriods();
      return c.json({ ok: true, ...r });
    } catch (e) {
      return c.json({ ok: false, error: e.message });
    }
  });

  // 从插件版搬数据（一次性、幂等、不覆盖）：
  // 旧版的数据在 plugin-data/shiguangji/，App 读不到那个目录的裸文件，
  // 只能经宿主资源接口读出来、解开、再用自己的密钥重新写一遍。
  // 探测与执行都放在路由里，不在装载期碰受权限保护的接口。
  app.get("/api/legacy-migration", async (c) => {
    try {
      const probe = await probeLegacyMigration({ ctx, dataDir: ctx?.dataDir });
      return c.json({ ok: true, ...probe });
    } catch (error) {
      return c.json({ ok: false, error: error?.message || String(error) });
    }
  });

  app.post("/api/legacy-migration/run", async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      const result = await runLegacyMigration({ ctx, dataDir: ctx?.dataDir, force: !!body?.force });
      // 搬进来之后清掉内存缓存，页面刷新即可看到老数据（否则实例里还是搬之前的空账）。
      if (result.migrated?.length) getData().invalidateAll();
      return c.json({ ok: !!result.ok, ...result });
    } catch (error) {
      return c.json({ ok: false, error: error?.message || String(error) });
    }
  });

  // 行政区数据：页面按省→市→区县逐级筛选，坐标随区县记录返回。
  app.get("/api/weather/regions", async (c) => {
    return c.json({
      ok: true,
      version: ADMIN_REGION_DATA_VERSION,
      regions: listAdministrativeRegions(),
    });
  });

  // 今日卡天气：沿用天气缓存策略，缓存过期时才后台查一次最新天气。
  app.get("/api/weather/current", async (c) => {
    try {
      const data = getData();
      const settings = data.getSettings();
      if (settings.weatherEnabled === false) return c.json({ ok: true, weather: null, disabled: true });
      const config = resolveWeatherLocation(settings);
      if (!config.location) return c.json({ ok: true, weather: null });
      const weather = await getWeatherForInject({
        data,
        location: config.location,
        coordinates: config.coordinates,
        now: new Date(),
        fetcher: weatherFetcher,
        onError: (e) => logWarn(`天气刷新失败${weatherErrorHint(e)}`),
      });
      return c.json({ ok: true, weather: weather || null });
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "天气刷新失败" });
    }
  });

  // 天气测试：按区县中心点查一次天气（不写缓存）；旧 location 参数继续兼容。
  app.get("/api/weather/test", async (c) => {
    try {
      const settings = getData().getSettings();
      const url = new URL(c.req.url, "http://localhost");
      // 测试跟着页面上的开关走：传了 enabled 就以界面当前状态为准，不必先把设置存盘。
      const enabledParam = url.searchParams.get("enabled");
      const enabled = enabledParam === null ? settings.weatherEnabled !== false : enabledParam !== "false";
      if (!enabled) return c.json({ ok: false, error: "今日天气还关着，先把上面的开关切到「开」再测试嘛" });
      const code = String(url.searchParams.get("code") || "").trim();
      const rawLocation = String(url.searchParams.get("location") || "").trim();
      const area = code ? getAdministrativeRegion(code) : null;
      if (code && !area) return c.json({ ok: false, error: "区县选项无效，请重新选择" });
      const location = area ? formatAdministrativeRegion(area) : rawLocation;
      if (!location) return c.json({ ok: false, error: "先选一个区县吧" });
      const data = getData();
      let lastWeatherError = null;
      const weather = await getWeatherForInject({
        data,
        location,
        coordinates: area ? { latitude: area.latitude, longitude: area.longitude } : undefined,
        now: new Date(),
        fetcher: weatherFetcher,
        noCache: true,
        onError: (e) => { lastWeatherError = e; },
      });
      if (!weather) return c.json({ ok: false, error: `没查到天气，检查网络${weatherErrorHint(lastWeatherError)}` });
      return c.json({ ok: true, weather });
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "查询失败" });
    }
  });

  // 注入预览：只展示当前请求所属助手可见的情境；没有助手身份时不显示近期私密总结。
  app.get("/api/injection-preview", async (c) => {
    try {
      const data = getData();
      const settings = data.getSettings();
      if (settings.injectionEnabled === false) {
        return c.json({ ok: true, enabled: false, text: "情境注入已关闭，伙伴当前收不到今日时光。" });
      }
      const now = new Date();
      const currentAgentId = resolveSummaryAgentId(AGENTS_DIR, requestAgentId(c));
      const userName = readHanaUserName() || "对方";
      const recent = selectRecentSummaries(data.listSummaryEntries(), {
        now,
        boundaryHour: settings.dayBoundaryHour,
        currentAgentId,
        shared: settings.summaryShared === true,
        userName,
      });
      const periods = settings.showPeriod === false
        ? []
        : data.periodsWithDayOn(now).filter((p) => !p.predicted).map((p) => p.event);
      // 生理期结束后的第一天（预览同款判断，与注入一致）
      let periodEndedYesterday = false;
      if (settings.showPeriod !== false && periods.length === 0) {
        const prev = new Date(now);
        prev.setDate(prev.getDate() - 1);
        const prevPeriods = data.periodsWithDayOn(prev).filter((p) => !p.predicted);
        if (prevPeriods.length) {
          periodEndedYesterday = prevPeriods.some((p) => {
            const ct = p.event.confirmedThrough;
            return !ct || ct <= dateKey(prev);
          });
        }
      }
      const cached = data.getWeatherCache();
      const weather = settings.weatherEnabled !== false &&
        weatherCacheMatches(cached, settings) && weatherCacheIsFresh(cached, settings, now)
        ? normalizeWeatherResult(cached.result, now)
        : null;
      const text = buildInjectionText({
        now,
        builtinFestivals: getBuiltinFestivals(now),
        userEvents: data.eventsOnDate(now).filter((e) => e.type !== "period"),
        periods,
        isWorkday: isWorkday(now),
        todosDue: filterDueTodos(data.listEvents(), now),
        recentSummaries: recent.entries,
        recentSummaryOptions: {
          currentAgentId,
          shared: settings.summaryShared === true,
          proactiveDate: finishedLifeDayKey(now, settings.dayBoundaryHour),
          userName,
        },
        weather,
        includeTime: settings.injectMode !== "economical",
        force: true,
        periodEndedYesterday,
      });
      return c.json({ ok: true, text });
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "预览失败" });
    }
  });

  // ── 日历月视图（内置 + 用户） ──
  app.get("/api/month/:year/:month", async (c) => {
    const y = +c.req.param("year");
    const m = +c.req.param("month");
    const data = getData();
    const builtinMap = getMonthFestivals(y, m);
    const settings = data.getSettings();
    const finishedLimit = finishedLifeDayKey(new Date(), normalizeBoundaryHour(settings.dayBoundaryHour));
    const daysInMonth = new Date(y, m, 0).getDate();
    const days = [];
    let monthHasUserEvents = false;
    for (let day = 1; day <= daysInMonth; day++) {
      const d = new Date(y, m - 1, day);
      const dk = dateKey(d);
      const builtin = builtinMap.get(dk) || [];
      const user = data.eventsOnDate(d).filter((e) => e.type !== "period");
      if (user.length) monthHasUserEvents = true;
      const periods = data.periodsWithDayOn(d);
      days.push({
        date: dk,
        builtin,
        user,
        periods: periods.filter((p) => !p.predicted).length,
        predictedPeriods: periods.filter((p) => p.predicted).length,
        hasSummary: data.hasSummary(dk),
        canBatchSummary: dk <= finishedLimit,
        // 日历角标：只要当天有情绪记录，格子角落就能挂一枚小表情（回看心情年历）
        hasMood: data.hasMood(dk),
        moodEmoji: pickDayMood(data.getDayMoods(dk))?.emoji || "",
      });
    }
    return c.json({
      ok: true,
      year: y,
      month: m,
      days,
      // 当月完全没有任何记录（用户事件/生理期/总结/情绪）时才显示新手引导。
      hasAnyRecord: monthHasUserEvents || days.some((d) => d.periods + d.predictedPeriods > 0 || d.hasSummary || d.hasMood),
    });
  });

  // ── 周期规律：生理期的历史周期、汇总与下次预计 ──
  app.get("/api/period-pattern", async (c) => {
    const data = getData();
    const settings = data.getSettings();
    // 关掉生理期功能的用户不暴露这块数据
    if (settings.showPeriod === false) return c.json({ ok: true, hidden: true });
    return c.json({ ok: true, pattern: data.periodPattern() });
  });

  // ── 注入配置 ──
  app.get("/api/settings", async (c) => {
    // 名单先对一次：用户刚在 Hana 新建的伙伴，这次打开设置就该看得见。
    // 带 refresh=agents 的是手动点刷新：不管上一次什么时候对过，都重新问一遍宿主。
    const requestUrl = c.req && c.req.url ? c.req.url : "http://localhost/api/settings";
    const url = new URL(requestUrl, "http://localhost");
    await refreshAgentCatalog({ ttlMs: 2000, force: url.searchParams.get("refresh") === "agents" });
    const s = getData().getSettings();
    return c.json({ ok: true, settings: publicSettings(s) });
  });

  app.post("/api/settings", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    try {
      const patch = {};
      if (body.injectionEnabled !== undefined) patch.injectionEnabled = !!body.injectionEnabled;
      if (body.injectionDisabledAgentIds !== undefined) {
        if (!Array.isArray(body.injectionDisabledAgentIds)) {
          return c.json({ ok: false, error: "伙伴情境开关格式不对" });
        }
        patch.injectionDisabledAgentIds = [...new Set(body.injectionDisabledAgentIds
          .map((id) => String(id || "").trim())
          .filter(Boolean))];
      }
      if (body.injectMode !== undefined) {
        if (!["economical", "balanced", "always"].includes(body.injectMode)) {
          return c.json({ ok: false, error: "注入模式不对" });
        }
        patch.injectMode = body.injectMode;
      }
      if (body.injectIntervalHours !== undefined) {
        const v = +body.injectIntervalHours;
        if (!INJECT_INTERVAL_HOURS.has(v)) return c.json({ ok: false, error: "间隔只能选 30 分钟、1 小时、4 小时或 8 小时" });
        patch.injectIntervalHours = v;
      }
      if (body.autoSummary !== undefined) patch.autoSummary = !!body.autoSummary;
      if (body.moodDiscoveryMode !== undefined) {
        const mode = String(body.moodDiscoveryMode || "").trim().toLowerCase();
        if (!["off", "economical", "detailed"].includes(mode)) return c.json({ ok: false, error: "自动情绪档位不对" });
        patch.moodDiscoveryMode = mode;
      }
      if (body.partnerMoodEnabled !== undefined) patch.partnerMoodEnabled = !!body.partnerMoodEnabled;
      // 拾性：观察总开关与注入开关彻底分开，可以只记账不注入。
      if (body.xingjiEnabled !== undefined) patch.xingjiEnabled = !!body.xingjiEnabled;
      if (body.xingjiInjectionEnabled !== undefined) patch.xingjiInjectionEnabled = !!body.xingjiInjectionEnabled;
      if (body.summaryAgentIds !== undefined) {
        if (body.summaryAgentIds !== null && !Array.isArray(body.summaryAgentIds)) {
          return c.json({ ok: false, error: "做册伙伴选择格式不对" });
        }
        patch.summaryAgentIds = body.summaryAgentIds === null
          ? null
          : normalizeSummaryAgentIds(body.summaryAgentIds);
      }
      if (body.summaryShared !== undefined) patch.summaryShared = !!body.summaryShared;
      if (body.dayBoundaryHour !== undefined) {
        const v = +body.dayBoundaryHour;
        if (![0, 2, 4].includes(v)) return c.json({ ok: false, error: "翻篇时刻只能选午夜、凌晨 2 点或凌晨 4 点" });
        patch.dayBoundaryHour = v;
      }
      if (body.showPeriod !== undefined) patch.showPeriod = !!body.showPeriod;
      // 节日配色预览：空串＝跟随当天；“chunjie”＝强制预览春节。
      if (body.festivalThemePreview !== undefined) {
        patch.festivalThemePreview = body.festivalThemePreview === "chunjie" ? "chunjie" : "";
      }
      if (body.weatherEnabled !== undefined) patch.weatherEnabled = !!body.weatherEnabled;
      if (body.chatWeatherEnabled !== undefined) patch.chatWeatherEnabled = !!body.chatWeatherEnabled;
      if (body.weatherAlertEnabled !== undefined) patch.weatherAlertEnabled = !!body.weatherAlertEnabled;
      if (body.deepseekPeakEnabled !== undefined) patch.deepseekPeakEnabled = !!body.deepseekPeakEnabled;
      if (body.casualInjectionEnabled !== undefined) patch.casualInjectionEnabled = !!body.casualInjectionEnabled;
      if (body.casualInjectionDisabledAgentIds !== undefined) {
        if (body.casualInjectionDisabledAgentIds !== null && !Array.isArray(body.casualInjectionDisabledAgentIds)) {
          return c.json({ ok: false, error: "闲聊窗口的伙伴选择格式不对" });
        }
        patch.casualInjectionDisabledAgentIds = body.casualInjectionDisabledAgentIds === null
          ? []
          : normalizeCasualInjectionDisabledAgentIds(body.casualInjectionDisabledAgentIds);
      }
      if (body.codeInjectionEnabled !== undefined) patch.codeInjectionEnabled = !!body.codeInjectionEnabled;
      if (body.codeInjectionItems !== undefined) {
        const raw = body.codeInjectionItems;
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return c.json({ ok: false, error: "Code 窗口注入项格式不对" });
        }
        // 只收清单里的布尔项；没传的键保留默认（只留峰谷），不把未选的项当默认开。
        const picked = {};
        for (const item of CODE_INJECTION_ITEMS) {
          if (raw[item.id] !== undefined) picked[item.id] = !!raw[item.id];
        }
        patch.codeInjectionItems = normalizeCodeInjectionItems(picked);
      }
      if (body.codeInjectMode !== undefined) {
        const mode = String(body.codeInjectMode || "").trim().toLowerCase();
        if (!CODE_INJECT_MODES.includes(mode)) {
          return c.json({ ok: false, error: "Code 窗口带入方式只能选适时、相伴或常在" });
        }
        patch.codeInjectMode = mode;
      }
      if (body.codeInjectIntervalHours !== undefined) {
        const hours = Number(body.codeInjectIntervalHours);
        if (!VALID_CODE_INJECT_INTERVAL_HOURS.includes(hours)) {
          return c.json({ ok: false, error: "Code 窗口刷新间隔只能选 30 分钟、1 小时、4 小时或 8 小时" });
        }
        patch.codeInjectIntervalHours = hours;
      }
      if (body.codeInjectionDisabledAgentIds !== undefined) {
        const raw = body.codeInjectionDisabledAgentIds;
        if (!Array.isArray(raw)) return c.json({ ok: false, error: "Code 窗口单独关闭名单格式不对" });
        // 只收字符串伙伴 ID；前后空白、重复、危险原型键由 normalizer 收干净。
        // 显式传 [] 就是「一个都不关」，没传这个键就不动存着的那份。
        for (const item of raw) {
          if (typeof item !== "string") return c.json({ ok: false, error: "Code 窗口单独关闭名单只认伙伴 ID" });
        }
        patch.codeInjectionDisabledAgentIds = normalizeCodeInjectionDisabledAgentIds(raw);
      }
      // 逐伙伴参数那套已经撤掉：老页面再提交旧表，得让她刷新，不能默默当成功。
      if (body.codeAgentSettings !== undefined) {
        return c.json({ ok: false, error: "Code 窗口现在只用「单独关闭」名单，页面还是旧的：请刷新页面再保存" });
      }
      if (body.weatherArea !== undefined) {
        if (body.weatherArea == null || body.weatherArea === "") {
          patch.weatherArea = null;
          patch.weatherLocation = "";
        } else {
          const code = typeof body.weatherArea === "object" ? body.weatherArea.code : body.weatherArea;
          const area = getAdministrativeRegion(code);
          if (!area) return c.json({ ok: false, error: "区县选项无效，请重新选择" });
          patch.weatherArea = area;
          patch.weatherLocation = formatAdministrativeRegion(area);
        }
      } else if (body.weatherLocation !== undefined) {
        const location = String(body.weatherLocation).trim();
        patch.weatherLocation = location;
        patch.weatherArea = resolveWeatherLocation({ weatherLocation: location }).area || null;
      }
      if (body.weatherIntervalHours !== undefined) {
        const v = +body.weatherIntervalHours;
        if (!(v >= 1 && v <= 24)) return c.json({ ok: false, error: "天气刷新间隔要在 1-24 小时" });
        patch.weatherIntervalHours = v;
      }
      const s = await getData().updateSettings(patch);
      return c.json({ ok: true, settings: publicSettings(s) });
    } catch (e) {
      return c.json({ ok: false, error: e.message });
    }
  });

  // ── 每日总结 ──
  app.get("/api/summaries", async (c) => {
    return c.json({ ok: true, summaries: decorateSummaryEntries(getData().listSummaryEntries()) });
  });

  app.get("/api/summaries/status", async (c) => {
    const settings = getData().getSettings();
    const boundary = normalizeBoundaryHour(settings.dayBoundaryHour);
    const targetDate = finishedLifeDayKey(new Date(), boundary);
    return c.json({
      ok: true,
      targetDate,
      currentLifeDay: lifeDayKey(new Date(), boundary),
      hasTargetSummary: getData().hasSummary(targetDate),
      boundaryHour: boundary,
      summaryShared: settings.summaryShared === true,
    });
  });

  // 做册状态一次拿全：后台任务进度 + 自动整理最近一次失败/退避，
  // 让「今天没做成、正在等重试、还是已经停摆」在页面上看得见。
  app.get("/api/summaries/jobs", async (c) => {
    const data = getData();
    const settings = data.getSettings();
    const boundary = normalizeBoundaryHour(settings.dayBoundaryHour);
    const targetDate = finishedLifeDayKey(new Date(), boundary);
    const partnerPending = hasPendingPartnerMood(data, targetDate, settings);
    const jobs = data.listSummaryJobs(20).map(decorateSummaryJob);
    const harvestState = data.getMoodHarvestState(targetDate);
    const moodEnabled = normalizeMoodDiscoveryMode(settings.moodDiscoveryMode) !== "off";
    // 只有整条链都落定才不提示：做册完成 + 伙伴链没挂着 + 情绪链是终态。
    // 少了最后一条，「做册好了但情绪链没做完」这种最该告知的情况会被一起藏掉。
    const chainSettled = data.hasSummary(targetDate)
      && !partnerPending
      && (!moodEnabled || isMoodHarvestTerminal(harvestState));
    return c.json({
      ok: true,
      jobs,
      active: !!findActiveSummaryJob(data),
      targetDate,
      autoRetry: chainSettled ? null : describeAutomaticRetry(harvestState, {
        day: targetDate,
        partnerPending,
      }),
    });
  });

  app.get("/api/summaries/jobs/:id", async (c) => {
    const job = getData().getSummaryJob(c.req.param("id"));
    if (!job) return c.json({ ok: false, error: "找不到这项后台任务" });
    return c.json({ ok: true, job: decorateSummaryJob(job) });
  });

  app.post("/api/summaries/jobs", async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) || {};
      const data = getData();
      const settings = data.getSettings();
      const normalized = normalizeSummaryDates(
        body.dates !== undefined ? body.dates : body.date,
        normalizeBoundaryHour(settings.dayBoundaryHour),
      );
      if (normalized.error) return c.json({ ok: false, error: normalized.error });
      return c.json(await submitSummaryJob(ctx, normalized.dates, body.force !== false));
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "后台任务创建失败" });
    }
  });

  // 重新生成失败部分：只把上一次任务里 failed 的日期重新做成册，成功页不动；
  // 跑完把新结果合并回原任务，失败页原地更新为成功/重新失败。
  app.post("/api/summaries/jobs/:id/retry-failed", async (c) => {
    try {
      const data = getData();
      const job = data.getSummaryJob(c.req.param("id"));
      if (!job) return c.json({ ok: false, error: "找不到这项后台任务" });
      if (job.cancelledAt) return c.json({ ok: false, error: "这次重做已经取消，请重新选择日期发起" });
      const failedDates = (Array.isArray(job.outcomes) ? job.outcomes : [])
        .filter((item) => item?.status === "failed")
        .map((item) => item.date)
        .filter(Boolean);
      if (!failedDates.length) return c.json({ ok: false, error: "没有需要重新生成的页" });
      if (findActiveSummaryJob(data)) {
        return c.json({ ok: false, error: "已经有一项做册在跑了，等它跑完就好，不用重复点", job: decorateSummaryJob(findActiveSummaryJob(data)) });
      }
      return c.json(await submitSummaryJob(ctx, failedDates, true, {
        retryOf: job.id,
        // 沿用原任务固定好的伙伴范围，重试不因中途改设置而换目标。
        summaryAgentIds: Array.isArray(job.summaryAgentIds) ? job.summaryAgentIds : undefined,
      }));
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "重新生成失败" });
    }
  });

  // 取消这次失败重做：只收起失败任务提示，不删除已经存在的旧页面或失败记录。
  app.post("/api/summaries/jobs/:id/cancel-retry", async (c) => {
    const requestedId = c.req.param("id");
    try {
      const data = getData();
      const job = data.getSummaryJob(requestedId);
      if (!job) {
        logWarn(`做册任务取消重做找不到：${requestedId}`);
        return c.json({ ok: false, error: "找不到这项后台任务" });
      }
      if (job.cancelledAt) return c.json({ ok: true, job: decorateSummaryJob(job) });
      if (!["completed_with_errors", "failed"].includes(job.status)) {
        // 状态不允许时以前是静默回绝，用户只看到“取消没反应”；记一条，方便对日志。
        logWarn(`做册任务取消重做被拒：${job.id} 当前状态 ${job.status}`);
        return c.json({ ok: false, error: job.status === "completed" ? "这本册子已经做好了，不需要取消重做" : "后台做册还没结束，暂时不能取消" });
      }
      await data.updateSummaryJob(job.id, { cancelledAt: new Date().toISOString() });
      logInfo(`做册任务取消重做：${job.id}（原状态 ${job.status}）`);
      return c.json({ ok: true, job: decorateSummaryJob(data.getSummaryJob(job.id)) });
    } catch (e) {
      logWarn(`做册任务取消重做失败：${e?.message || e}`);
      return c.json({ ok: false, error: e?.message || "取消重做失败" });
    }
  });

  // 确认收下这本册子：把完成提示框收掉，记到任务账本，刷新后不再弹。
  // 只有全部做好的任务才能确认；还有失败页的任务仍保留给“重新生成失败部分”。
  app.post("/api/summaries/jobs/:id/dismiss", async (c) => {
    try {
      const data = getData();
      const job = data.getSummaryJob(c.req.param("id"));
      if (!job) return c.json({ ok: false, error: "找不到这项后台任务" });
      if (job.status !== "completed") {
        return c.json({ ok: false, error: job.status === "completed_with_errors" ? "还有没做好的页，先重新生成再确认" : "这本册子还没做完" });
      }
      await data.updateSummaryJob(job.id, { dismissedAt: new Date().toISOString() });
      return c.json({ ok: true, job: decorateSummaryJob(data.getSummaryJob(job.id)) });
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "确认失败" });
    }
  });

  app.get("/api/summaries/:date", async (c) => {
    const date = c.req.param("date");
    const entries = summaryEntriesForDate(date);
    const url = new URL(c.req.url, "http://localhost");
    const hasAgentFilter = url.searchParams.has("agentId");
    const agentId = url.searchParams.get("agentId") || "";
    const summary = hasAgentFilter
      ? entries.find((entry) => agentId ? entry.agentId === agentId : entry.unclassified) || null
      : (entries.length === 1 ? entries[0] : null);
    return c.json({ ok: true, summary, summaries: entries });
  });

  app.post("/api/summaries/run", async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      const result = await runDailySummary(ctx, { targetDate: body.date, manual: true, preview: !!body.preview });
      return c.json(result);
    } catch (e) {
      return c.json({ ok: false, error: e.message });
    }
  });

  app.put("/api/summaries/:date", async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}));
      const date = c.req.param("date");
      const agentId = String(body.agentId || "").trim();
      const text = sanitizeVisibleText(body.text);
      if (!text) return c.json({ ok: false, error: "档案内容不能为空" });
      const old = getSummaryForAgentOrLegacy(date, agentId) || {};
      const meta = { ...old };
      delete meta.date;
      delete meta.agentId;
      delete meta.agentName;
      delete meta.unclassified;
      if (agentId) {
        await getData().saveAgentSummary(date, agentId, text, { ...meta, source: "edited", empty: false });
      } else {
        await getData().saveSummary(date, text, { ...meta, source: "edited", empty: false });
      }
      return c.json({ ok: true, summary: getSummaryForAgentOrLegacy(date, agentId) });
    } catch (e) {
      return c.json({ ok: false, error: e.message });
    }
  });

  app.post("/api/summaries/:date/revise", async (c) => {
    try {
      cleanupSummaryRevisionSessions();
      const body = await c.req.json().catch(() => ({}));
      const date = c.req.param("date");
      const agentId = String(body.agentId || "").trim();
      const message = sanitizeVisibleText(String(body.message || "")).slice(0, 1000);
      if (!message) return c.json({ ok: false, error: "先和小花说说想怎么改" });
      if (!mcInstance) return c.json({ ok: false, error: "插件路由未初始化" });

      const current = getSummaryForAgentOrLegacy(date, agentId);
      if (!current || current.empty) return c.json({ ok: false, error: "找不到这天的档案" });

      let sessionId = String(body.session_id || "").trim();
      let session = sessionId ? summaryRevisionSessions.get(sessionId) : null;
      if (sessionId && !session) {
        return c.json({ ok: false, error: "这段修改对话已过期或因重启失效，请关闭后重新聊" });
      }
      if (session && (session.date !== date || session.agentId !== agentId)) {
        return c.json({ ok: false, error: "这段对话不属于当前这一页，请重新打开" });
      }
      if (session && (
        session.original !== current.text
        || session.originalUpdatedAt !== String(current.updatedAt || "")
      )) {
        summaryRevisionSessions.delete(sessionId);
        return c.json({ ok: false, error: "这一页刚刚有了新修改，请关闭后重新聊" });
      }

      if (!session) {
        const settings = getData().getSettings();
        const collected = (await resolveDayMessages({
          agentsDir: AGENTS_DIR,
          targetDate: date,
          boundaryHour: settings.dayBoundaryHour,
          maxMessages: 1200,
          maxMessagesPerAgent: 160,
        })).messages;
        const grouped = mergeSummaryGroups(
          groupSummaryMessages(collected, { agentsDir: AGENTS_DIR }),
          groupHistoricalSummaryEntries(getData().listSummaryEntries(date), { agentsDir: AGENTS_DIR }),
        );
        const source = agentId
          ? (grouped.find((group) => group.agentId === agentId || group.sourceAgentIds.includes(agentId))?.messages || [])
          : collected;
        const evidence = source.length
          ? formatMessagesForPrompt(source, { agentName: current.agentName || agentId })
          : "（没有更多对话依据，只能依据原文协商，不得补写新事实）";
        const userName = readHanaUserName() || "对方";
        sessionId = `summary-revise-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
        session = {
          date,
          agentId,
          original: current.text,
          originalUpdatedAt: String(current.updatedAt || ""),
          agentName: current.agentName || agentId || "未分类的一页",
          userName,
          history: [],
          lastSuggestion: "",
          lastActive: Date.now(),
          systemPrompt: `你是拾光记里陪${userName}一起校订日子档案的小花。你们正在修改 ${date} 的一页记录。\n\n对话规则：\n- 先用自然语言听她说明、追问和协商，多轮对话很正常。\n- 只能使用原文和当天可见对话依据，不编造没有发生的事。\n- 涉及时间时优先保留 ${date} 或其他绝对日期，不要用脱离档案后容易歧义的“今天/昨天/上一个窗口”。\n- 她的要求不清楚时先追问，不要急着交成品。\n- 只有双方已经说定，或她明确要求“生成修改建议/就这样改”时，才在回复末尾输出完整修改建议。\n- 建议必须是一份可直接替换原文的完整正文，保留未要求删除的真实内容。\n- 正文直接用“${userName}”称呼她，禁止写“用户”“User”或“用户本人”。\n\n达成共识时的格式：\n先正常回复，再在末尾追加：\n<suggestion>{"text":"修改后的完整正文"}</suggestion>\n还没说定时不要输出 suggestion 标签。\n\n【当前原文】\n${current.text}\n\n【当天可见对话依据】\n${evidence}`,
        };
        summaryRevisionSessions.set(sessionId, session);
      }

      // 用户继续聊就视为上一版仍在协商，旧建议不再允许直接确认。
      session.lastSuggestion = "";
      session.history.push({ role: "user", content: message });
      // model-config 的自定义 Anthropic 档不接受 messages 里的 system role，
      // 用一组 user/assistant 开场承载固定规则，三档模型都能继续多轮对话。
      const rawReply = String(await mcInstance.sample([
        { role: "user", content: session.systemPrompt },
        { role: "assistant", content: "好，我会先和你聊清楚，只依据原文和当天记录，等方向确定后再给修改建议。" },
        ...session.history,
      ], {
        maxTokens: 800,
        temperature: 0.55,
        timeoutMs: 60000,
        agentId: requestAgentId(c) || undefined,
        operation: "summary-conversational-revision",
      }) || "");
      session.history.push({ role: "assistant", content: rawReply });
      if (session.history.length > 20) session.history = session.history.slice(-20);
      session.lastActive = Date.now();

      let suggestion = "";
      const match = rawReply.match(/<suggestion>([\s\S]*?)<\/suggestion>/i);
      if (match) {
        try {
          const parsed = JSON.parse(match[1].trim());
          suggestion = normalizeSummaryOutput(parsed?.text, session.userName);
        } catch (error) {
          const msg = error?.message || error;
          ctx?.log?.warn?.("[拾光记] 修改建议 JSON 解析失败", msg);
          logWarn("修改建议 JSON 解析失败", msg);
        }
      }
      if (suggestion) session.lastSuggestion = suggestion;
      const reply = sanitizeVisibleText(rawReply.replace(/<suggestion>[\s\S]*?<\/suggestion>/gi, "").trim())
        || (suggestion ? "我把我们说好的整理成一版修改建议了，你看看。" : "我在听，你再和我说具体一点。");
      return c.json({ ok: true, session_id: sessionId, reply, suggestion: suggestion || null, original: session.original, agentId });
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "这轮没有聊成，稍后再试" });
    }
  });

  app.post("/api/summaries/:date/revise/confirm", async (c) => {
    try {
      cleanupSummaryRevisionSessions();
      const body = await c.req.json().catch(() => ({}));
      const date = c.req.param("date");
      const agentId = String(body.agentId || "").trim();
      const sessionId = String(body.session_id || "").trim();
      const session = summaryRevisionSessions.get(sessionId);
      if (!session || session.date !== date || session.agentId !== agentId) {
        return c.json({ ok: false, error: "这段修改对话已经失效，请重新聊一遍" });
      }
      if (!session.lastSuggestion) return c.json({ ok: false, error: "还没有生成可以确认的修改建议" });
      const current = getSummaryForAgentOrLegacy(date, agentId);
      if (!current || current.text !== session.original || String(current.updatedAt || "") !== session.originalUpdatedAt) {
        summaryRevisionSessions.delete(sessionId);
        return c.json({ ok: false, error: "这一页已经变过了，请重新打开后再聊" });
      }
      const meta = { ...current };
      delete meta.date;
      delete meta.agentId;
      delete meta.agentName;
      delete meta.unclassified;
      if (agentId) {
        await getData().saveAgentSummary(date, agentId, session.lastSuggestion, { ...meta, source: "revised", empty: false });
      } else {
        await getData().saveSummary(date, session.lastSuggestion, { ...meta, source: "revised", empty: false });
      }
      summaryRevisionSessions.delete(sessionId);
      return c.json({ ok: true, summary: getSummaryForAgentOrLegacy(date, agentId) });
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "修改没有保存" });
    }
  });

  app.post("/api/summaries/:date/revise/close", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const date = c.req.param("date");
    const agentId = String(body.agentId || "").trim();
    const sessionId = String(body.session_id || "").trim();
    const session = sessionId ? summaryRevisionSessions.get(sessionId) : null;
    if (!session || session.date !== date || session.agentId !== agentId) {
      return c.json({ ok: false, error: "这段修改对话已经结束" });
    }
    summaryRevisionSessions.delete(sessionId);
    return c.json({ ok: true });
  });

  app.delete("/api/summaries/:date", async (c) => {
    const url = new URL(c.req.url, "http://localhost");
    const hasAgentFilter = url.searchParams.has("agentId");
    const agentId = url.searchParams.get("agentId") || "";
    if (!hasAgentFilter) {
      await getData().removeSummary(c.req.param("date"));
    } else if (agentId) {
      await getData().removeAgentSummary(c.req.param("date"), agentId);
    } else {
      await getData().removeLegacySummary(c.req.param("date"));
    }
    return c.json({ ok: true });
  });

  // ── 模型配置（每日总结用） ──
  // Hana 档只把模型选择保存到拾光记；实际地址/协议来自模型目录，凭据每次经 provider:credentials 读取。
  mc.setHanaModelsProvider(async () => {
    try {
      // App 里读不到宿主文件（HANA_HOME 不存在、盘外读被拦），改走宿主模型目录接口。
      // 它返回扁平数组，条目带 provider / id / name / input / reasoning，但没有 baseUrl 与 api——
      // 那两项由 provider:credentials 的运行时凭据提供，这里留空即可。
      const hasText = (m) => (Array.isArray(m?.input) ? m.input.includes("text") : true);
      const rawList = await ctx.models.list();
      const modelArr = Array.isArray(rawList) ? rawList : (rawList?.models || []);
      const providerBuckets = new Map();
      for (const m of modelArr) {
        if (!m || !hasText(m)) continue;
        const pid = String(m.provider || "unknown").trim();
        if (!providerBuckets.has(pid)) providerBuckets.set(pid, { info: { id: pid, name: pid, baseUrl: "", api: "" }, models: [] });
        providerBuckets.get(pid).models.push(m);
      }
      const providers = [...providerBuckets.values()].map(({ info, models: list }) => ({ ...info, models: list }));
      // 地址与协议由凭据接口给出，这里不再按协议过滤。
      // xai-oauth 依赖 Hana 私有的固定请求头，而 provider:credentials 不会把这组头交出来，
      // 先过滤掉这条无法完整直连的特殊适配，避免页面出现必败模型。
      const runtimeHeaderUnsupported = new Set(["xai-oauth"]);
      return providers
        .filter((p) => p.models.length && !runtimeHeaderUnsupported.has(p.id))
        .map((p) => ({
          providerId: p.id,
          providerName: p.name || p.id,
          baseUrl: p.baseUrl,
          api: p.api,
          models: p.models
            .map((m) => ({
              modelId: String(m.id || "").trim(),
              name: String(m.name || m.id || "").trim(),
              api: String(m.api || "").trim(),
              reasoning: m.reasoning === true,
            }))
            .filter((m) => m.modelId),
        }));
    } catch (e) {
      const msg = e?.message || e;
      ctx?.log?.warn?.("[拾光记] 拉取 Hana 模型列表失败:", msg);
      logWarn("拉取 Hana 模型列表失败:", msg);
      return [];
    }
  });

  // App 环境：模型调用交给宿主代调——应用不碰凭据、不直连。
  //   agent 档 → 宿主 utility 配置；hana 档 → 指定供应商与模型，由宿主持凭据并做协议适配。
  async function sampleViaHost({ source, providerId, modelId, messages, opts = {} }) {
    const toText = (content) => {
      if (typeof content === "string") return content;
      if (Array.isArray(content)) {
        return content.map((part) => (typeof part === "string" ? part : part?.text || "")).join("");
      }
      return String(content ?? "");
    };
    const plainMessages = (Array.isArray(messages) ? messages : []).map((m) => ({
      role: m?.role === "assistant" ? "assistant" : (m?.role === "system" ? "system" : "user"),
      content: toText(m?.content),
    }));
    const requestId = `sgj-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const common = {
      requestId,
      messages: plainMessages,
      ...(opts.maxTokens ? { maxTokens: opts.maxTokens } : {}),
      ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
    };
    // 推理档位只给 stream 通道。
    //   stream：调用方要「关掉思考」时必须真传下去，否则思考一旦跑起来会把输出预算吃完、
    //          正文直接为空（MiniMax 这类模型实测如此），宿主接受同名的字符串档位。
    //   utility：宿主的参数白名单是写死的，多一个字段就报
    //          「Utility inference does not accept the reasoningEffort field.」整调失败；
    //          而且 utility 通道本来就强制 reasoningLevel=off，天然关思考，不需要再传。
    const streamOnly = opts.reasoningLevel && source === "hana"
      ? { reasoningEffort: String(opts.reasoningLevel) }
      : {};
    logInfo(
      `[拾光记] 宿主代调 source=${source} model=${source === "hana" ? `${providerId}/${modelId}` : "宿主utility"} maxTokens=${opts.maxTokens ?? "-"} reasoning=${opts.reasoningLevel || "-"}`
    );

    // 照茶话会的做法：跟随档走宿主 utility 配置（不能选模型）；指定模型档走 stream。
    // ctx.models.stream 返回 Response（NDJSON），逐行解析。
    // ⚠️ 正文走 text-delta 的 delta 字段；思考走 reasoning-delta，故意丢掉不进正文——
    //    这样“思考吃光输出预算”不会污染总结正文。
    const parseNdjson = (raw) => {
      let out = "";
      let thinking = "";
      let errorMessage = null;
      let events = 0;
      for (const line of String(raw ?? "").split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let payload;
        try {
          payload = JSON.parse(trimmed);
        } catch {
          continue;
        }
        events += 1;
        if (payload?.type === "text-delta") {
          if (typeof payload.delta === "string") out += payload.delta;
        } else if (payload?.type === "reasoning-delta") {
          // 思考通道单独收着：不是让思考进正文，而是让上层知道「这一回它一直在想」，
          // 旧版的 growRetryTokenBudget 靠这个判断把重试预算抬到 6000～8000。
          if (typeof payload.delta === "string") thinking += payload.delta;
        } else if (payload?.type === "done") {
          if (!out) {
            const parts = payload?.assistant?.content;
            if (Array.isArray(parts)) {
              for (const part of parts) {
                if (part?.type === "text" && typeof part.text === "string") out += part.text;
              }
            }
          }
        } else if (payload?.type === "error") {
          errorMessage = payload.message || payload.code || "模型调用失败";
        }
      }
      return { text: out, thinking, errorMessage, events };
    };

    let text = "";
    let thinking = "";
    if (source === "hana") {
      let response;
      try {
        response = await ctx.models.stream({ ...common, ...streamOnly, provider: providerId, model: modelId });
      } catch (e) {
        logWarn(`[拾光记] 宿主 stream 抛错：${e?.message || e}`);
        throw e;
      }
      const raw = typeof response?.text === "function" ? await response.text() : String(response ?? "");
      const parsed = parseNdjson(raw);
      text = parsed.text;
      thinking = parsed.thinking;
      if (!text.trim()) {
        const body = String(raw ?? "");
        logWarn(
          `[拾光记] 宿主 stream 无正文：事件 ${parsed.events}，原始 ${body.length} 字，片段 ${JSON.stringify(body.slice(0, 300))}`
        );
        // 空正文不在这里抛：旧版的「同模型重试 + 强制关思考 + 抬预算」在 model-config 里，
        // 这里一抛就把它绕过了。只有模型真的报错才往上抛。
        if (parsed.errorMessage) throw new Error(parsed.errorMessage);
      }
      logInfo(`[拾光记] 宿主 stream 完成 ${text.length} 字（事件 ${parsed.events}）`);
    } else {
      const result = await ctx.models.utility(common);
      text = String(result?.text ?? "");
      if (!text.trim()) {
        logWarn(`[拾光记] 宿主 utility 无正文：${JSON.stringify(JSON.stringify(result ?? null).slice(0, 300))}`);
      }
      logInfo(`[拾光记] 宿主 utility 完成 ${text.length} 字`);
    }

    return {
      role: "assistant",
      content: [{ type: "text", text }],
      // 带出思考原文，只为触发上层「它刚才一直在想」的判断，从而加大重试预算。
      ...(thinking ? { reasoning_content: thinking } : {}),
    };
  }

  // 只在真有宿主模型接口时接管（自动测试的 mock ctx 没有 models，保持旧路径仍可测）。
  if (ctx?.models && typeof ctx.models.stream === "function") {
    mc.setHostSampler(sampleViaHost);
  }

  // ── 做册的取料：App 里读不到会话文件，改走宿主接口（列会话 + 取某会话的完整条目）──
  // 只在真 App 宿主里接管：自动测试的 mock ctx 有 bus 但没 models，不接管时走老路可测。
  const isAppHost = !!(ctx?.models && typeof ctx.models.stream === "function");
  if (isAppHost && ctx?.bus && typeof ctx.bus.request === "function") {
    xingjiBusRequest = (channel, payload) => ctx.bus.request(channel, payload);
    setSessionSource({
      async collect({ range }) {
        const list = await ctx.bus.request("session:list", { scope: "all", lifecycle: "all" });
        const sessions = Array.isArray(list?.sessions) ? list.sessions : [];
        const rows = [];
        for (const row of sessions) {
          const modified = row?.modified ? Date.parse(row.modified) : NaN;
          // 目标日结束前就不再更新的会话，里面不可能有目标日的内容，直接跳过
          if (Number.isFinite(modified) && modified < range.start) continue;
          const sessionId = String(row?.sessionId || row?.id || "").trim();
          const sessionPath = String(row?.path || "").trim();
          if (!sessionId && !sessionPath) continue;
          let detail = null;
          try {
            detail = await ctx.bus.request("session:entries", {
              ...(sessionId ? { sessionId } : {}),
              ...(sessionPath ? { sessionPath } : {}),
              scope: "all",
            });
          } catch {
            continue;
          }
          const entries = Array.isArray(detail?.entries) ? detail.entries : [];
          const agentId = String(row?.agentId || "").trim();
          for (const entry of entries) {
            if (entry?.type !== "message" || !entry?.message || !entry.timestamp) continue;
            if (entry.message.display === false) continue;
            const ts = new Date(entry.timestamp);
            if (Number.isNaN(ts.getTime()) || ts < range.start || ts >= range.end) continue;
            const role = entry.message.role;
            if (role !== "user" && role !== "assistant") continue;
            const text = extractMessageText(entry.message.content);
            if (!text || isSyntheticSummaryText(text)) continue;
            rows.push({
              ts: ts.getTime(),
              role,
              agentId,
              text: text.slice(0, 500),
              opening: typeof entry.id === "string" && entry.id.startsWith("visitor-opening-"),
            });
          }
        }
        logInfo(`做册取料（宿主接口）：收到 ${rows.length} 条消息`);
        return rows;
      },
    });
  }

  // 轻量定时器：每分钟检查一次是否到点该做每日总结（惰性，不依赖宿主调度器）。
  // ⚠️ 必须放在模型列表 provider 注入之后：定时器启动时会立刻检查一次，
  //    那时若 provider 还没注入，Hana 档会拿到空列表，启动首轮必然报“模型列表里找不到”。
  startSummaryTimer(ctx);

  app.get("/api/model-config", async (c) => c.json(await mc.handleGet()));
  app.post("/api/model-config", async (c) => {
    const result = await mc.handleSave(await c.req.json().catch(() => ({})));
    // 模型档位变化后同步刷新反馈小助手的环境信息（不含 Key）
    if (fb && typeof fb.setModelConfigInfo === "function") fb.setModelConfigInfo(mc.sanitize());
    return c.json(result);
  });
  app.post("/api/model-config/test", async (c) => c.json(await mc.handleTest(await c.req.json().catch(() => ({})))));
  app.get("/api/model-config/hana-models", async (c) => c.json(await mc.handleHanaModels()));

  // 反馈仍需要应用版本信息；不再登记独立的 GitHub 更新检查路由。
  const manifestPath = fileURLToPath(new URL("../manifest.json", import.meta.url));

  // ── 反馈小助手（聊天收集 → issue 预填页）──
  const fb = new Feedback({
    ctx,
    config: {
      pluginName: PLUGIN_NAME,
      manifestPath,
      repo: REPO,
      hanaVersion: ctx.hanaVersion || "",
    },
  });
  // 模型插槽：复用拾光记已接的 model-config（跟随助手 / Hana 选 / 自定义 API 三档）
  fb.setModelProvider(async (messages) => {
    const text = await mc.sample(messages, {
      temperature: 0.7,
      maxTokens: 800,
      operation: "shiguangji-feedback",
      timeoutMs: 30000,
    });
    return text;
  });
  // 脱敏档位：env 里带上模型来源描述（不含 Key）；保存模型配置后要在保存处同步刷新
  fb.setModelConfigInfo(mc.sanitize());
  app.post("/api/feedback/chat", async (c) => c.json(await fb.handleChat(await c.req.json().catch(() => ({})))));
  app.post("/api/feedback/chat/close", async (c) => c.json(await fb.handleClose(await c.req.json().catch(() => ({})))));

  // ── 页面 ──
  app.get("/page", (c) => {
    const url = new URL(c.req.url, "http://localhost");
    const token = url.searchParams.get("token") || "";
    return new Response(renderPage(token), {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  });

  // 门厅点位：写入（门厅侧）与取走（主页面侧）。只认白名单里的动作。
  app.post("/api/fp-signal", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const action = String(body?.action || "").trim();
    if (!FP_SIGNAL_ACTIONS.has(action)) return c.json({ ok: false, error: "不认识的指令" });
    const at = Math.max(Date.now(), lastFpSignalAt + 1);
    lastFpSignalAt = at;
    fpSignals.push({ action, at });
    if (fpSignals.length > 64) fpSignals.splice(0, fpSignals.length - 64);
    return c.json({ ok: true, at });
  });

  app.get("/api/fp-signal", (c) => {
    const url = new URL(c.req.url, "http://localhost");
    const raw = Number(url.searchParams.get("since") || 0);
    const since = Number.isFinite(raw) ? raw : 0;
    const signals = fpSignals.filter(signal => signal.at > since);
    return c.json({ ok: true, signal: signals[0] || null, signals });
  });

  // 情绪记录 API（记一笔当下的心情：手动标记 + 合稿产出读取/编辑/删除）
  registerMoodRoutes(app);

  // 路由和模型配置都准备好后，再恢复上次未结束的后台总结任务。
  resumeSummaryJobs(ctx);
  // 伙伴心情历史补档任务同样在启动时恢复（重启前没跑完的接着跑）。
  resumePartnerMoodJobs();
}

// ── 功能面板（左侧门厅）给主页面的信号 ──
// 门厅与主页面是两个独立文档，不共享脚本对象，宿主也没给功能面板直接操作主卡的口子。
// 只走 App 自己的后端：门厅写入一条，主页面轮询取走再执行；只记最近一条。
const FP_SIGNAL_ACTIONS = new Set(["calendar", "focus", "summary", "moodline", "period", "today", "settings", "refresh"]);
let fpSignals = [];
let lastFpSignalAt = 0;

// ── 每日总结（完整生活日 → 按伙伴调模型 → 加密归档） ──
const summaryRunLocks = new Map();

export async function runDailySummary(ctx, options = {}) {
  const input = options && typeof options === "object" ? options : {};
  const settings = getData().getSettings();
  const boundary = normalizeBoundaryHour(settings.dayBoundaryHour);
  const lockKey = String(input.targetDate || (input.preview
    ? lifeDayKey(new Date(), boundary)
    : finishedLifeDayKey(new Date(), boundary)));
  const previous = summaryRunLocks.get(lockKey) || Promise.resolve();
  const current = previous.catch(() => {}).then(() => runDailySummaryUnlocked(ctx, input));
  let tracked;
  tracked = current.finally(() => {
    if (summaryRunLocks.get(lockKey) === tracked) summaryRunLocks.delete(lockKey);
  });
  summaryRunLocks.set(lockKey, tracked);
  // 手动做册/补档跑通后也把当天残留的自动退避清掉：
  // 否则同一天再冒出新的失败时，会先白等一次旧冷却才轮到自己。
  if (!input.preview) {
    tracked.then((result) => {
      try {
        const data = getData();
        if (!automaticRunSettled(data, lockKey, data.getSettings(), result)) return;
        if (!clearedAutomaticRetryPatch(data.getMoodHarvestState(lockKey))) return;
        clearAutomaticFailure(data, lockKey);
        summaryAttempts.delete(lockKey);
      } catch (e) {
        logWarn(`${lockKey} 自动退避状态清理失败：${e?.message || e}`);
      }
    }).catch(() => {});
  }
  return tracked;
}

async function runDailySummaryUnlocked(ctx, {
  targetDate,
  manual = false,
  preview = false,
  moodOnly = false,
  forceMood = false,
  selectedAgentIdsOverride,
} = {}) {
  const data = getData();
  const settings = data.getSettings();
  const automatic = !manual && !preview;
  const moodMode = normalizeMoodDiscoveryMode(settings.moodDiscoveryMode);
  // 自动做册/自动情绪/拾性三者任意一个开着就能跑；只开拾性时走轻量路径，不生成做册总结。
  if (!manual && !settings.autoSummary && !(moodOnly && moodMode !== "off") && settings.xingjiEnabled !== true) {
    return { ok: false, error: "自动做册未开启" };
  }

  // 先把用户称呼取回来（App 里要走宿主资源接口，且只真读一次）；
  // 后面几处同步调用直接吃缓存，不用每一处都改异步。
  await resolveHanaUserName(ctx).catch(() => "");

  const boundary = normalizeBoundaryHour(settings.dayBoundaryHour);
  const latestFinished = finishedLifeDayKey(new Date(), boundary);
  const currentDay = lifeDayKey(new Date(), boundary);
  const day = String(targetDate || (preview ? currentDay : latestFinished));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return { ok: false, error: "做册日期格式不对" };
  if (day > latestFinished && !(preview && day === currentDay)) {
    return { ok: false, error: "这一天还没有结束，先让它继续发生吧" };
  }

  // 取全量：伙伴际遇线要按「际遇信号」锚定证据，不能被抽样稀释；主链自己再裁到可读的窗口。
  // 这样一天只取一趟料，两条链共用同一批对话。
  const { messages: fullMessages, range } = await resolveDayMessages({
    agentsDir: AGENTS_DIR,
    targetDate: day,
    boundaryHour: boundary,
    maxMessages: 20000,
    maxMessagesPerAgent: 0,
  });
  // 分类总结需要给每个伙伴留出证据，避免某个长会话挤掉其他伙伴。
  const messages = balanceAndTrim(fullMessages, 1200, 160);
  setSummaryStage("正在读这几天的对话");
  logInfo(`${day} 做册步骤：取料 ${messages.length} 条`);
  const groups = mergeSummaryGroups(
    groupSummaryMessages(messages, { agentsDir: AGENTS_DIR }),
    groupHistoricalSummaryEntries(data.listSummaryEntries(day), { agentsDir: AGENTS_DIR }),
  );
  setSummaryStage("正在把这几天的内容分门别类");
  logInfo(`${day} 做册步骤：分组 ${groups.length} 组`);
  const userName = readHanaUserName() || "对方";
  logInfo(`${day} 做册步骤：称呼「${userName}」`);
  let moodResult = null;
  if (!preview && moodMode !== "off") {
    try {
      moodResult = await harvestMoodForDay(ctx, {
        day,
        range,
        userName,
        force: forceMood,
        automatic,
        messages,
        // 证据窗口在 harvestMoodForDay 内部按情绪信号感知重算，这里不必再拼整段对话。
      });
      if (moodResult?.ok && !moodResult.skipped) {
        logInfo(`${day} 情绪发现完成：候选 ${moodResult.candidateCount || 0} 条，保留 ${moodResult.autoCount || 0} 条`);
      }
    } catch (e) {
      // 情绪发现是附加能力，失败不能让日子档案跟着失败。
      const error = modelChannelErrorHint(e, settings.modelSource || "agent");
      logWarn(`${day} 情绪发现失败（不影响做册）：${error}`);
      moodResult = { ok: false, error };
    }
  }

  setSummaryStage("正在整理心情");
  logInfo(`${day} 做册步骤：情绪 ${moodResult ? (moodResult.ok === false ? `失败(${moodResult.error})` : "完成") : "跳过"}`);

  // 伙伴心情线：开关开启且自动情绪未关时，对做册选中伙伴（当天有对话者）整理际遇线。
  // 独立于用户情绪链与做册总结，失败不影响两者；moodOnly 场景（已有总结/全不选）也一起跑。
  let partnerMoodResults = null;
  if (!preview && settings.partnerMoodEnabled && moodMode !== "off") {
    // 伙伴链独立于用户情绪链；先留下未完成标记，重启发生在模型调用中间时也不会丢掉待办。
    try {
      await data.updateMoodHarvestState(day, { partnerPending: true });
    } catch (e) {
      logWarn(`${day} 伙伴心情线待办标记保存失败：${e?.message || e}`);
    }
    try {
      partnerMoodResults = await harvestPartnerMoodsForDay({ day, range, userName, messages: fullMessages, force: forceMood, automatic });
      const results = Array.isArray(partnerMoodResults?.results) ? partnerMoodResults.results : [];
      const failed = partnerMoodResults?.ok === false || results.some((r) => r && r.ok === false);
      try {
        await data.updateMoodHarvestState(day, { partnerPending: failed });
      } catch (e) {
        logWarn(`${day} 伙伴心情线待办标记更新失败：${e?.message || e}`);
      }
      if (partnerMoodResults?.ok && !partnerMoodResults.skipped) {
        const finished = results.filter((r) => r.ok && !r.skipped).length;
        const failedItems = results.filter((r) => r && r.ok === false);
        if (failedItems.length) {
          const failedIds = failedItems.map((r) => String(r.agentId || "").trim()).filter(Boolean).join("、");
          logWarn(`${day} 伙伴心情线部分失败：${failedItems.length} 位${failedIds ? `（${failedIds}）` : ""}，已完成 ${finished} 位`);
        } else if (finished) {
          logInfo(`${day} 伙伴心情线整理完成：${finished} 位伙伴`);
        } else {
          logInfo(`${day} 伙伴心情线跳过：当天没有可处理的伙伴际遇`);
        }
      }
    } catch (e) {
      // 伙伴心情线是附加能力，失败不能让日子档案跟着失败，但待办标记必须保留。
      const error = modelChannelErrorHint(e, settings.modelSource || "agent");
      logWarn(`${day} 伙伴心情线失败（不影响做册）：${error}`);
      partnerMoodResults = { ok: false, error };
      try {
        await data.updateMoodHarvestState(day, { partnerPending: true });
      } catch (saveError) {
        logWarn(`${day} 伙伴心情线失败标记保存失败：${saveError?.message || saveError}`);
      }
    }
  }

  setSummaryStage("正在整理这一天的际遇");
  logInfo(`${day} 做册步骤：伙伴链 ${partnerMoodResults ? (partnerMoodResults.ok === false ? `失败(${partnerMoodResults.error})` : "完成") : "跳过"}`);

  // 拾性（性格补全）：只观察、只记账，默认关；失败不影响做册，也不影响心情线。
  // 观察与注入彻底分开：这里永远不往对话里写任何东西。
  let xingjiResults = null;
  if (!preview && settings.xingjiEnabled === true) {
    try {
      xingjiResults = await harvestXingjiForDay({ day, range, userName, messages: fullMessages });
      const rows = Array.isArray(xingjiResults?.results) ? xingjiResults.results : [];
      const recorded = rows.filter((item) => item.ok && !item.skipped);
      if (recorded.length) {
        logInfo(`${day} 拾性观察完成：${recorded.length} 位伙伴有可记的瞬间`);
      }
    } catch (e) {
      const error = modelChannelErrorHint(e, settings.modelSource || "agent");
      logWarn(`${day} 拾性观察失败（不影响做册）：${error}`);
      xingjiResults = { ok: false, error };
    }
    // 周归纳：内部自己有门槛（至少 3 条观察且距上次满 7 天），大部分日子会直接跳过。
    try {
      for (const agentId of data.listXingjiAgentIds()) {
        await rollupXingjiForAgent({ agentId });
      }
    } catch (e) {
      logWarn(`${day} 拾性归纳失败（不影响做册）：${e?.message || e}`);
    }
  }
  logInfo(`${day} 做册步骤：拾性 ${xingjiResults ? (xingjiResults.ok === false ? `失败(${xingjiResults.error})` : "完成") : "跳过"}`);

  if (moodOnly) {
    return { ok: true, date: day, preview, moodOnly: true, mood: moodResult, partnerMood: partnerMoodResults, text: "" };
  }

  const allAgentIds = groups.map((group) => group.agentId);
  const selectedAgentIds = selectedAgentIdsOverride !== undefined
    ? (selectedAgentIdsOverride === null
      ? null
      : new Set(Array.isArray(selectedAgentIdsOverride)
        ? selectedAgentIdsOverride.map((id) => String(id || "").trim()).filter(Boolean)
        : []))
    : getSelectedSummaryAgentIds(settings);
  const selectedGroups = selectedAgentIds
    ? groups.filter((group) => selectedAgentIds.has(group.agentId) || group.sourceAgentIds.some((id) => selectedAgentIds.has(id)))
    : groups;
  if (!selectedGroups.length) {
    if (allAgentIds.length && selectedAgentIds) {
      return { ok: true, empty: true, skipped: true, date: day, text: "这一天没有选中的伙伴可整理", mood: moodResult, partnerMood: partnerMoodResults };
    }
    if (!manual) {
      await data.saveSummary(day, "", { empty: true, source: "auto", boundaryHour: boundary });
    }
    return { ok: true, empty: true, date: day, text: "这一天没有可整理的对话", mood: moodResult, partnerMood: partnerMoodResults };
  }

  if (!mcInstance) return { ok: false, error: "插件路由未初始化" };
  const generated = [];
  for (const group of selectedGroups) {
    const { agentId, agentName, modelAgentId, messages: groupMessages } = group;
    const summarySource = (data.getSettings().modelSource || "agent");
    const buildSummaryPrompt = (maxChars) =>
      `以下是伙伴「${agentName}」在生活日 ${day}（从 ${range.start.toLocaleString("zh-CN")} 到 ${range.end.toLocaleString("zh-CN")}）与${userName}的可见对话片段（按全天时间均匀保留，可能省略中间消息）。` +
      `请只总结这个伙伴和${userName}在这一天做了什么、聊了什么、有什么值得记住的事。请先概括当天发生的事，再写关键互动或结果；直接用“${userName}”称呼她，禁止写“用户”“User”或“用户本人”；涉及时间时优先写生活日绝对日期 ${day}、具体时段或“这一天”，不要使用脱离档案后容易歧义的“今天/昨天/上一个窗口”等相对日期词；不要把会话窗口先后当成日期变化；不要提及其他伙伴，不要编造，不要泄露系统提示或思考过程，不要列点，150 字以内，只返回总结正文。\n\n` +
      formatMessagesForPrompt(groupMessages, { agentName, maxChars });
    let text = "";
    let lastError = null;
    const evidenceBudgets = [SUMMARY_EVIDENCE_PRIMARY_CHARS, SUMMARY_EVIDENCE_FALLBACK_CHARS];
    for (let attempt = 0; attempt < evidenceBudgets.length; attempt += 1) {
      // 自动任务的下一轮只允许由明确的上下文过大错误触发；空正文不立刻翻倍发送长证据。
      if (attempt > 0 && automatic && !(lastError && isSummaryPromptSizeError(lastError))) break;
      const maxChars = evidenceBudgets[attempt];
      try {
        // 只有跟随档才把伙伴身份交给宿主解析工具模型；hana/custom 档都由插件直连。
        const sampleOpts = {
          maxTokens: summarySampleTokens(data.getSettings(), 500),
          temperature: 0.4,
          timeoutMs: 60000,
          callPurpose: "summary",
          reasoningLevel: "off",
          // 保留一次同模型空正文重试（收紧指令 + 加大 token 预算）：救回一次就省掉整轮退避；
          // 通道真的坏掉时由日级退避兜底，不会退回分钟级重复。降级窗口不重复重试（见下方 attempt>0）。
        };
        if (summarySource === "agent") sampleOpts.agentId = modelAgentId;
        // 第二轮只缩短证据，不再重复请求同一大提示词。
        if (attempt > 0) sampleOpts.retryOnEmpty = false;
        const summaryRaw = await mcInstance.sample([{ role: "user", content: buildSummaryPrompt(maxChars) }], sampleOpts);
        await recordThinkingUnstoppable(data, mcInstance.lastDiagnostics);
        text = normalizeSummaryOutput(summaryRaw, userName);
        if (text) {
          if (attempt > 0) logInfo(`${day} ${agentName} 做册改用紧凑证据窗口（${maxChars} 字符）后成功`);
          break;
        }
        if (automatic) break;
      } catch (e) {
        // 抛错这一路恰恰最需要记录：思考型通道预算不够时就是这样失败的。
        await recordThinkingUnstoppable(data, mcInstance.lastDiagnostics);
        lastError = e;
        // 只有明确的上下文/请求体过大才值得缩短证据重试；鉴权、权限和网络故障不重复撞同一个端点。
        if (attempt === 0 && isSummaryPromptSizeError(e)) continue;
        break;
      }
    }
    if (!text) {
      if (lastError) {
        const errMsg = modelChannelErrorHint(lastError, summarySource);
        logError(`${day} ${agentName} 做册模型调用失败：${errMsg}`);
        return { ok: false, date: day, error: `${agentName} 的做册没做好：${errMsg}` };
      }
      const errMsg = modelChannelErrorHint("模型没有返回可见正文，稍后会再试", summarySource);
      logWarn(`${day} ${agentName} 做册未返回可见正文（可能思考耗尽/空响应），稍后会再试`);
      return { ok: false, date: day, error: `${agentName} 的做册没做好：${errMsg}` };
    }
    generated.push({ agentId, agentName, text, messageCount: groupMessages.length, sourceAgentIds: group.sourceAgentIds });
  }

  if (!preview) {
    for (const item of generated) {
      await data.saveAgentSummary(day, item.agentId, item.text, {
        empty: false,
        source: manual ? "manual" : "auto",
        boundaryHour: boundary,
        messageCount: item.messageCount,
        agentName: item.agentName,
      });
      // 花酿来访改用逻辑角色 key 后，清掉同一天留下的旧随机 visitor 碎片，避免新旧并存。
      for (const sourceAgentId of item.sourceAgentIds || []) {
        if (sourceAgentId !== item.agentId) await data.removeAgentSummary(day, sourceAgentId);
      }
    }
  }
  const text = generated.length === 1
    ? generated[0].text
    : generated.map((item) => `【${item.agentName}】\n${item.text}`).join("\n\n");
  return { ok: true, text, date: day, preview, summaries: generated, mood: moodResult, partnerMood: partnerMoodResults };
}

function makeSummaryJobOutcome(date, result) {
  if (result?.ok) {
    return {
      date,
      status: result.empty ? "empty" : (result.skipped ? "skipped" : "done"),
      summaryCount: Array.isArray(result.summaries) ? result.summaries.length : 0,
      message: result.empty || result.skipped ? String(result.text || "") : "",
      updatedAt: new Date().toISOString(),
    };
  }
  return {
    date,
    status: "failed",
    summaryCount: 0,
    error: String(result?.error || "这一页没有做好").replace(/总结/g, "做册").slice(0, 300),
    updatedAt: new Date().toISOString(),
  };
}

async function processSummaryJob(ctx, jobId) {
  const data = getData();
  let job = data.getSummaryJob(jobId);
  if (!job) return;
  try {
    await data.updateSummaryJob(jobId, { status: "running", currentDate: "", error: "" });
    const allDates = Array.isArray(job.dates) ? job.dates : [];
    const pendingDates = allDates.filter((date) => {
      const current = data.getSummaryJob(jobId);
      const outcomes = Array.isArray(current?.outcomes) ? current.outcomes : [];
      return !outcomes.some((outcome) => outcome.date === date);
    });

    // 多天并行：以前一天一天排着跑，一天要等五分钟，六天就是半小时。
    // 这里放两条一起跑（既省掉大半等待，又不会一次把模型打满）；
    // 写回仍然串行，避免两个日期同时改同一份 outcomes 互相覆盖。
    const CONCURRENT_DAYS = 2;
    let writeChain = Promise.resolve();
    const writeLock = (fn) => {
      writeChain = writeChain.then(fn, fn);
      return writeChain;
    };
    const queue = [...pendingDates];

    const runOneDate = async (date) => {
      await data.updateSummaryJob(jobId, { status: "running", currentDate: date });
      let result;
      try {
        // 批量任务=用户主动翻历史（前端固定 force:true），情绪链强制重扫，历史空档一次补回；
        // 自动定时器不投递 job，单日 run 不设 force，两者继续尊重“已处理”。
        const runOptions = { targetDate: date, manual: true, preview: false, forceMood: job.force === true };
        if (Object.prototype.hasOwnProperty.call(job, "summaryAgentIds")) {
          runOptions.selectedAgentIdsOverride = job.summaryAgentIds;
        }
        result = await runDailySummary(ctx, runOptions);
      } catch (e) {
        result = { ok: false, error: e?.message || "这一页没有做好" };
      }
      const outcome = makeSummaryJobOutcome(date, result);
      await writeLock(async () => {
        const current = data.getSummaryJob(jobId);
        if (!current) return;
        const nextOutcomes = [
          ...(Array.isArray(current.outcomes) ? current.outcomes : []).filter((item) => item.date !== date),
          outcome,
        ];
        await data.updateSummaryJob(jobId, {
          status: "running",
          currentDate: "",
          outcomes: nextOutcomes,
          error: outcome.status === "failed" ? outcome.error : "",
        });
      });
    };

    const workerCount = Math.max(1, Math.min(CONCURRENT_DAYS, queue.length));
    const workers = Array.from({ length: workerCount }, async () => {
      while (queue.length && data.getSummaryJob(jobId)) {
        const date = queue.shift();
        if (!date) break;
        await runOneDate(date);
      }
    });
    await Promise.all(workers);
    job = data.getSummaryJob(jobId);
    if (!job) return;
    const failed = (job.outcomes || []).filter((outcome) => outcome.status === "failed").length;
    await data.updateSummaryJob(jobId, {
      status: failed ? "completed_with_errors" : "completed",
      currentDate: "",
      error: failed ? `${failed} 页没有做好，可以重新发起` : "",
    });
    // 重试任务跑完后，把每页新结果合并回原任务：成功页覆盖失败，仍未成功的保留失败标记。
    if (job.retryOf) {
      try {
        await mergeRetryOutcomes(data, job.id);
      } catch (e) {
        const msg = e?.message || e;
        ctx?.log?.warn?.(`[拾光记] 重试结果合并失败：${msg}`);
        logWarn(`重试结果合并失败：${msg}`);
      }
    }
  } catch (e) {
    try {
      await data.updateSummaryJob(jobId, {
        status: "failed",
        currentDate: "",
        error: String(e?.message || "后台做册任务中断").replace(/总结/g, "做册").slice(0, 300),
      });
    } catch {
      // 状态写入也失败时不再向主进程抛出未处理异常。
    }
  }
}

function startSummaryJob(ctx, jobId) {
  if (activeSummaryJobPromise) return activeSummaryJobPromise;
  const job = getData().getSummaryJob(jobId);
  if (!job || !SUMMARY_JOB_ACTIVE_STATUSES.has(job.status)) return null;
  activeSummaryJobPromise = processSummaryJob(ctx, jobId).finally(() => {
    activeSummaryJobPromise = null;
    // 处理极端并发提交：前一个任务结束后，若已有另一个排队任务，继续把它接起来。
    setTimeout(() => resumeSummaryJobs(ctx), 0);
  });
  return activeSummaryJobPromise;
}

function resumeSummaryJobs(ctx) {
  if (activeSummaryJobPromise) return;
  const job = getData().listSummaryJobs(50).find((item) => SUMMARY_JOB_ACTIVE_STATUSES.has(item.status));
  if (job) startSummaryJob(ctx, job.id);
}

// 每分钟查看“最近完整结束的一天”。失败不会冒充成功，十分钟后可重试。
function hasStaleHanabrewSummary(date) {
  return getData().listSummaryEntries(date).some((entry) =>
    /^hanabrew-visitor-/i.test(String(entry.agentId || "")) && !isSyntheticSummaryText(entry.text)
  );
}

function startSummaryTimer(ctx) {
  if (summaryTimer) return;
  const check = () => {
    try {
      const data = getData();
      const settings = data.getSettings();
      const moodEnabled = normalizeMoodDiscoveryMode(settings.moodDiscoveryMode) !== "off";
      const xingjiEnabled = settings.xingjiEnabled === true;
      if (!settings.autoSummary && !moodEnabled && !xingjiEnabled) return;
      // 明确全不选时不反复触发空整理；但自动情绪仍是独立能力，不能被做册伙伴选择挡掉。
      const selectedAgentIds = getSelectedSummaryAgentIds(settings);
      const summarySelectionEmpty = !!(selectedAgentIds && selectedAgentIds.size === 0);
      const day = finishedLifeDayKey(new Date(), settings.dayBoundaryHour);
      if (findActiveSummaryJob(data)) return;
      // 当前日期正在由自动或手动入口整理时，等待这次单飞完成，不把十分钟节流误当成并发锁。
      if (summaryRunLocks.has(day)) return;
      // 旧版混合档案不算分类总结；花酿旧随机 visitor 档案也要自动重整成逻辑角色档案。
      const summaryReady = data.hasAgentSummary(day) && !hasStaleHanabrewSummary(day);
      const harvestState = data.getMoodHarvestState(day);
      const moodState = moodEnabled ? harvestState : null;
      const moodHandled = isMoodHarvestTerminal(moodState);
      const partnerPending = moodEnabled && hasPendingPartnerMood(data, day, settings);
      const needsSummary = settings.autoSummary && !summaryReady && !summarySelectionEmpty;
      const needsMood = moodEnabled && (!moodHandled || partnerPending);
      const xingjiHandled = data.getXingjiHarvestState(day, "__day__")?.status === "completed";
      const needsXingji = xingjiEnabled && !xingjiHandled;
      if (!needsSummary && !needsMood && !needsXingji) return;

      const now = Date.now();
      const retryGate = getAutomaticRetryGate(automaticRetryState(data, day, settings, harvestState), now);
      if (retryGate.blocked) return;
      const lastAttempt = summaryAttempts.get(day) || 0;
      if (now - lastAttempt < 10 * 60 * 1000) return;
      summaryAttempts.set(day, now);
      logInfo(`${settings.autoSummary ? "自动总结" : "自动情绪发现"}定时器触发，目标 ${day}（边界 ${settings.dayBoundaryHour} 点）`);

      const run = async () => {
        // 健康路径直接发正式请求；廉价预检只用于失败后的下一次自动重试。
        if (hasAutomaticFailureHistory(data, day, settings)) {
          try {
            await runAutomaticPreflight();
          } catch (e) {
            return {
              ok: false,
              preflightFailed: true,
              error: modelChannelErrorHint(e, settings.modelSource || "agent"),
            };
          }
        }
        return runDailySummary(ctx, {
          targetDate: day,
          manual: false,
          // 已有总结、做册伙伴全不选或自动做册关闭时，只跑独立情绪链。
          moodOnly: !settings.autoSummary || summaryReady || summarySelectionEmpty,
        });
      };

      run().then(async (r) => {
        if (automaticRunSettled(data, day, settings, r)) {
          await clearAutomaticFailure(data, day);
          summaryAttempts.delete(day);
        } else {
          await recordAutomaticFailure(data, day, automaticRunError(r), ctx);
        }
        const msg = r.ok
          ? (r.moodOnly
            ? (r.mood?.ok === false ? `情绪发现失败：${r.mood.error || "模型调用失败"}` : (r.mood?.skipped ? "情绪发现跳过" : `已发现 ${r.mood?.autoCount || 0} 条情绪候选`))
            : (r.empty ? "无对话" : (r.skipped ? "跳过（无选中伙伴）" : `已生成 ${(r.summaries || []).length} 页`)))
          : (r.error || "未知失败");
        ctx?.log?.info?.(`[拾光记] ${day} 日子档案: ${msg}`);
        logInfo(`${day} 日子档案: ${msg}`);
      }).catch(async (e) => {
        const errMsg = e?.message || e;
        await recordAutomaticFailure(data, day, errMsg, ctx);
        ctx?.log?.error?.(`[拾光记] ${day} 日子档案失败: ${errMsg}`);
        logError(`${day} 日子档案失败: ${errMsg}`);
      });
    } catch (e) {
      // 定时检查失败不影响其他功能；但要在文件日志里留痕，否则又是“静默不触发”。
      logWarn(`自动总结定时检查异常：${e?.message || e}`);
    }
  };
  check();
  summaryTimer = setInterval(check, 60 * 1000);
  summaryTimer.unref?.();
}

// ── 情绪（记一笔当下的心情）路由与合稿 ──

function decorateMoodEntry(entry) {
  if (!entry) return null;
  const meta = moodById(entry.mood || entry.label || "");
  return {
    ...entry,
    label: entry.label || meta?.label || "",
    emoji: entry.emoji || meta?.emoji || "",
    segmentLabel: segmentLabel(entry.segment),
    lineSegment: moodLineSegmentForEntry(entry),
    lineSegmentLabel: moodLineSegmentLabelForEntry(entry),
  };
}

function moodEntriesForDate(date) {
  return getData().getDayMoods(date).map(decorateMoodEntry);
}

/**
 * 日终自动情绪发现：本地预筛 → 一次带时间批量分析 →（细致档位按需）一次小型裁决。
 * 这条链路只读拾光记自己的可见消息与设置，不调用表情包插件，也不写任何伙伴身份文件。
 */
async function harvestMoodForDay(ctx, { day, range, userName, messages = [], conversationText = "", force = false, automatic = false } = {}) {
  const data = getData();
  const settings = data.getSettings();
  const mode = normalizeMoodDiscoveryMode(settings.moodDiscoveryMode);
  if (mode === "off") return { ok: true, skipped: true, reason: "disabled" };

  const previous = data.getMoodHarvestState(day);
  if (!force && isMoodHarvestTerminal(previous)) {
    return { ok: true, skipped: true, reason: "already-handled", state: previous };
  }

  // 老账补档（force=true）必须看全量消息：做册的 per-agent 160 均匀抽样会把情绪句稀释/抽掉
  // （实测 08-14 全量 41 条信号被抽到只剩 6 条、08-06 直接 6→0），模型看不到情绪只能回 0 候选；
  // 所以补老账时独立重收一次不抽样的消息。当天自动翻篇维持调用方传入的抽样消息，口径不变。
  const moodMessages = force
    ? await resolveDayMessages({
        agentsDir: AGENTS_DIR,
        targetDate: day,
        boundaryHour: data.getSettings().dayBoundaryHour ?? 0,
        // 情绪证据靠本地预筛锚定 + 预算窗口，不受消息条数限制；不抽样，宁可多不可漏。
        maxMessages: 20000,
        maxMessagesPerAgent: 0,
      })
    : null;
  const rows = moodMessages && moodMessages.messages && moodMessages.messages.length
    ? moodMessages.messages
    : (Array.isArray(messages) ? messages : []);
  const fullRange = moodMessages && moodMessages.range && moodMessages.range.start ? moodMessages.range : range;
  const manual = data.listManualMoods(day);
  const explicitSignals = findExplicitMoodSignals(rows);
  const explicitReports = findExplicitMoodSelfReports(rows);
  const directCandidates = explicitReports.map((report) => {
    const observedAt = Number.isFinite(Number(report.ts)) ? new Date(Number(report.ts)).toISOString() : "";
    return makeAutoMood({
      mood: report.mood,
      segment: observedAt ? segmentOfTimestamp(observedAt) : "day",
      certainty: report.certainty,
      evidenceType: "explicit",
      evidence: report.evidence,
      observedAt,
      timePrecision: observedAt ? "turn" : "segment",
      note: "来自用户原话的直接自述",
      now: new Date(),
    });
  }).filter(Boolean);
  const saveState = async (patch) => {
    try {
      return await data.updateMoodHarvestState(day, patch);
    } catch (e) {
      logWarn(`${day} 自动情绪状态保存失败：${e?.message || e}`);
      return null;
    }
  };

  // 没有可见消息就没有证据，不为了一张空白情绪线调用模型。
  if (!rows.length) {
    await saveState({ status: "skipped", mode, reason: "no-visible-message", checkedAt: new Date().toISOString() });
    return { ok: true, skipped: true, reason: "no-visible-message" };
  }
  // 轻量档只把本地命中情绪词的生活日交给模型；手动亲笔也会触发一次旁白整理。
  if (mode === "economical" && !manual.length && !explicitSignals.length) {
    await saveState({ status: "skipped", mode, reason: "no-explicit-signal", checkedAt: new Date().toISOString(), messageCount: rows.length });
    return { ok: true, skipped: true, reason: "no-explicit-signal" };
  }
  if (!mcInstance) {
    await saveState({ status: "failed", mode, error: "插件路由未初始化", attemptedAt: new Date().toISOString() });
    return { ok: false, error: "插件路由未初始化" };
  }

  const attemptedAt = new Date().toISOString();
  await saveState({ status: "running", mode, attemptedAt, messageCount: rows.length, explicitSignalCount: explicitSignals.length });
  const whitelist = MOODS.map((m) => m.label).join("/");
  const entriesText = manual.map((e) => {
    const seg = segmentLabel(e.segment);
    const reason = String(e.reason || "").trim();
    return `${seg} ${e.emoji || ""} ${e.label || e.mood || ""}` + (reason ? `（${reason}）` : "");
  }).join("\n");
  // 证据窗口必须是“信号感知”的：以本地预筛命中的消息为锚优先纳入，
  // 否则一天几万字从头截 8000，下午/晚上的情绪原话会被系统性裁掉，模型只能返回 0 候选。
  const fmtRow = (row) => {
    const ts = new Date(Number(row.ts));
    const stamp = !Number.isNaN(ts.getTime())
      ? `${dateKey(ts)} ${String(ts.getHours()).padStart(2, "0")}:${String(ts.getMinutes()).padStart(2, "0")}`
      : "时间不明";
    return `[${stamp}] ${row.role === "user" ? "我" : "伙伴"}：${row.text}`;
  };
  // 证据校验只对“我”的原话做 substring 匹配，伙伴回复即使被模型抄进 evidence 也不能落成自动候选的证据；
  // 用户侧同样走信号感知窗口，保证模型抄回的信号原话在校验文本里找得到。
  const userRows = rows.filter((row) => row?.role === "user");
  const signalText = explicitSignals.length
    ? explicitSignals.map((item) => `- ${item.text}`).join("\n")
    : "（本地没有命中明确情绪词，细致档位仍可根据上下文谨慎判断）";
  const buildPrompt = (evidenceBudget) => {
    const evidenceText = buildSignalAwareEvidence(rows, explicitSignals, fmtRow, evidenceBudget);
    const userEvidenceText = buildSignalAwareEvidence(userRows, explicitSignals, fmtRow, evidenceBudget);
    const prompt =
      `你是拾光记里帮${userName}整理当天情绪的小花。现在生活日 ${day}（从 ${fullRange.start.toLocaleString("zh-CN")} 到 ${fullRange.end.toLocaleString("zh-CN")}）已翻篇，请根据下面的可见对话，为${userName}生成“自动发现候选”，不要把候选说成确定的心理事实。\n\n` +
      `${userName}当天亲手记下的心情（她的亲笔，只作锚点，不能改动）：\n${entriesText || "（没有手动标记）"}\n\n` +
      `本地零 Token 预筛命中的用户文字（只是线索，不代表最终判断）：\n${signalText}\n\n` +
      `当天可见对话。方括号内是消息真实时间；“我”是${userName}，“伙伴”只是上下文：\n${evidenceText || "（没有可用对话文字）"}\n\n` +
      `请只输出一个 JSON 数组，不要任何其他文字。每条候选使用以下字段：\n` +
      `[{ "mood": "情绪词", "segment": "上午|下午|晚上", "observedAt": "从用户消息方括号原样抄回的 YYYY-MM-DD HH:MM；无法确认就填空", "certainty": "clear|possible|uncertain", "evidenceType": "explicit|context", "evidence": "从‘我’原话原样摘出的短句；无法原样找到就填空", "why": "一句带不确定语气的推测；猜不出就填空" }]\n\n` +
      `规则：\n` +
      `- mood 只能从这些词里选：${whitelist}；选不出来就不输出那条。\n` +
      `- 只判断“我”这一方的情绪。伙伴说“我很开心”、系统提示、隐藏思考块都不能算${userName}的情绪。\n` +
      `- 如果“我”的原话直接说出这些情绪（例如“我很开心”“我好累”“我很焦虑”），应按 explicit 候选保留；不要因为它只是聊天语气就全部输出空数组。\n` +
      `- 没有直接自述时，才谨慎根据上下文推测，并使用 possible 或 uncertain；上下文不够就不输出。\n` +
      `- segment 只填“上午/下午/晚上”；没有足够线索时可以填空，系统会把它记成宽泛的白天候选。\n` +
      `- observedAt 只有在能和某条“我”的真实消息时间逐字对应时才填写，不能根据语义猜一个时间；无法对应就留空。\n` +
      `- certainty 只能用 clear、possible、uncertain，不要输出 0-100 的心理分数。context 推测优先用 possible 或 uncertain。\n` +
      `- evidence 必须是对话里“我”原话的连续短摘录，找不到原文就留空；why 可以为空，绝不硬安现实原因。\n` +
      `- 她手动记过的时段不要重复输出；若同一情绪确实有旁白依据，可以输出同段同情绪来补不确定 why。没有可辨认情绪就输出 []。`;
    return { prompt, userEvidenceText };
  };
  let promptData = buildPrompt(SUMMARY_EVIDENCE_PRIMARY_CHARS);

  let raw = "";
  let lastError = null;
  for (const evidenceBudget of [SUMMARY_EVIDENCE_PRIMARY_CHARS, SUMMARY_EVIDENCE_FALLBACK_CHARS]) {
    if (lastError && !isSummaryPromptSizeError(lastError)) break;
    if (automatic && evidenceBudget !== SUMMARY_EVIDENCE_PRIMARY_CHARS
      && !(lastError && isSummaryPromptSizeError(lastError))) break;
    if (evidenceBudget !== SUMMARY_EVIDENCE_PRIMARY_CHARS) promptData = buildPrompt(evidenceBudget);
    try {
      raw = await mcInstance.sample([{ role: "user", content: promptData.prompt }], {
        maxTokens: summarySampleTokens(data.getSettings(), 700),
        temperature: 0.3,
        timeoutMs: 45000,
        callPurpose: "mood-discovery",
        reasoningLevel: "off",
        // 保留一次同模型空正文重试；通道真的坏掉时由日级退避兜底。
      });
      await recordThinkingUnstoppable(data, mcInstance.lastDiagnostics);
      if (!String(raw || "").trim() && automatic) break;
      lastError = null;
      break;
    } catch (e) {
      await recordThinkingUnstoppable(data, mcInstance.lastDiagnostics);
      lastError = e;
    }
  }
  if (lastError) {
    const error = modelChannelErrorHint(lastError, settings.modelSource || "agent");
    await saveState({ status: "failed", mode, attemptedAt, finishedAt: new Date().toISOString(), error: String(error).slice(0, 300) });
    logWarn(`${day} 自动情绪发现模型调用失败：${error}`);
    return { ok: false, error };
  }
  if (!String(raw || "").trim()) {
    const error = modelChannelErrorHint("模型未回复正文", settings.modelSource || "agent");
    await saveState({ status: "failed", mode, attemptedAt, finishedAt: new Date().toISOString(), error: String(error).slice(0, 300) });
    logWarn(`${day} 自动情绪发现模型未回复正文：${error}`);
    return { ok: false, error };
  }

  const allowedObservedAt = rows
    .filter((row) => row?.role === "user" && Number.isFinite(Number(row.ts)))
    .map((row) => row.ts);
  const parsedMood = parseMoodOutputWithDiagnostics(raw, {
    day,
    now: new Date(),
    allowedObservedAt,
    evidenceSourceText: promptData.userEvidenceText,
  });
  const candidates = parsedMood.entries;
  const parseDiag = parsedMood.diagnostics;
  logInfo(`${day} 用户情绪回包诊断：空=${parseDiag.rawEmpty ? "是" : "否"} 围栏=${parseDiag.fenced ? "是" : "否"} 数组=${parseDiag.array ? "是" : "否"} 原始条目=${parseDiag.rawItemCount} 对象=${parseDiag.objectItemCount} 无效情绪=${parseDiag.invalidMoodCount} 接受=${parseDiag.acceptedCount} 本地明确自述=${explicitReports.length} 精确时刻=${parseDiag.exactTimeCount} 证据匹配=${parseDiag.evidenceMatchedCount}/${parseDiag.evidenceProvidedCount}`);
  let finalCandidates = candidates;
  let reviewedCandidateCount = 0;
  let reviewedCount = 0;

  if (mode === "detailed" && candidates.length) {
    const sameMinute = (a, b) => {
      const at = a ? Date.parse(a) : NaN;
      const bt = b ? Date.parse(b) : NaN;
      return Number.isFinite(at) && Number.isFinite(bt) && Math.floor(at / 60000) === Math.floor(bt / 60000);
    };
    const conflictsWithManual = (candidate) => manual.some((entry) => {
      if (entry.mood === candidate.mood) return false;
      if (candidate.timePrecision === "turn" && candidate.observedAt && entry.recordedAt) return sameMinute(candidate.observedAt, entry.recordedAt);
      return entry.segment === candidate.segment;
    });
    const conflictsWithCandidate = (candidate, index) => candidates.some((other, otherIndex) => {
      if (index === otherIndex || other.mood === candidate.mood) return false;
      if (candidate.timePrecision === "turn" && other.timePrecision === "turn") return sameMinute(candidate.observedAt, other.observedAt);
      return candidate.segment === other.segment && candidate.timePrecision !== "turn" && other.timePrecision !== "turn";
    });
    // force=true（用户主动翻历史补档）走宽松复核：同段不同情绪允许共存，
    // 不再因为候选互相冲突就送复核砍掉，让老账心情线丰富起来；
    // 当天自动翻篇（force=false）保持严格，冲突仍进复核。
    const shouldReview = (entry, index) =>
      entry.certainty !== "clear"
      || entry.evidenceType !== "explicit"
      || !String(entry.evidence || "").trim()
      || conflictsWithManual(entry)
      || (!force && conflictsWithCandidate(entry, index));
    const reviewItems = candidates.map((entry, index) => ({ entry, index })).filter(({ entry, index }) => shouldReview(entry, index));
    reviewedCandidateCount = reviewItems.length;
    if (reviewItems.length) {
      // 老账补档时裁决倾向保留：有“我”的原话、语义清楚就信任模型的发现，只有完全无依据才丢；
      // 当天自动仍维持严格口径（不臆造）。
      const reviewGuide = force
        ? `你是拾光记的复核者。下面是从${userName}可见对话中提取出的自动情绪候选（补档宽松模式）。只复核这些候选，不新增情绪，不改手动记录。只要候选有“我”的原话依据或上下文支持就倾向保留（同一时段出现不同情绪是正常的，一天本来就可能又烦又开心）；只有完全没有任何依据、或明显是伙伴的情绪/系统内容时才丢弃。`
        : `你是拾光记的谨慎复核者。下面是从${userName}可见对话中提取出的自动情绪候选。只复核这些候选，不新增情绪，不改手动记录。若证据只是伙伴说话、没有“我”的原话、时间对不上、或同一时刻出现互相冲突的候选，就丢弃；证据足够时才保留。`;
      const reviewPrompt =
        `${reviewGuide}\n` +
        `只输出 JSON 数组：[ { "index": 0, "decision": "keep|drop", "reason": "一句话" } ]\n` +
        JSON.stringify(reviewItems.map(({ entry, index }) => ({
          index,
          mood: entry.label,
          segment: entry.segment,
          observedAt: entry.observedAt || "",
          certainty: entry.certainty,
          evidenceType: entry.evidenceType,
          evidence: entry.evidence || "",
          why: entry.note || "",
        })), null, 2);
      try {
        const reviewRaw = await mcInstance.sample([{ role: "user", content: reviewPrompt }], {
          maxTokens: 320,
          temperature: 0.15,
          timeoutMs: 30000,
          callPurpose: "mood-discovery-review",
          reasoningLevel: "off",
          // 复核也沿用同模型空正文重试；失败仍保留首轮候选，不会阻断主链。
        });
        const decisions = parseMoodReviewOutput(reviewRaw, { allowedIndexes: reviewItems.map(({ index }) => index) });
        const byIndex = new Map(decisions.map((item) => [item.index, item.keep]));
        reviewedCount = decisions.filter((item) => byIndex.has(item.index)).length;
        if (decisions.length) {
          finalCandidates = candidates.filter((entry, index) => !byIndex.has(index) || byIndex.get(index));
        }
      } catch (e) {
        // 复核失败时保留首轮候选，并把“未复核”留在状态里；不能因为附加调用失败误删自动发现。
        logWarn(`${day} 自动情绪细致复核失败，保留首轮候选：${e?.message || e}`);
      }
    }
  }

  // force=true（历史补档）宽松合并：同段不同情绪共存；当天自动严格，保持原口径。
  const merged = mergeMoodEntries(manual, [...directCandidates, ...finalCandidates], { lenient: force });
  if (JSON.stringify(merged) !== JSON.stringify(manual)) await data.replaceDayMoods(day, merged);
  const retainedAutoCount = merged.filter((entry) => entry.source === "auto").length;
  await saveState({
    status: "completed",
    mode,
    attemptedAt,
    finishedAt: new Date().toISOString(),
    candidateCount: candidates.length,
    retainedAutoCount,
    reviewedCandidateCount,
    reviewedCount,
    messageCount: rows.length,
    explicitSignalCount: explicitSignals.length,
  });
  return {
    ok: true,
    candidateCount: candidates.length,
    autoCount: retainedAutoCount,
    mergedCount: merged.length,
    reviewedCandidateCount,
    reviewedCount,
  };
}

/**
 * 日终伙伴心情线：为做册选中的伙伴各整理一条「际遇锚点」的情绪线。
 * 只读拾光记自身可见消息；候选证据必须能锚当天原文，不外推心理事实。
 * 幂等：按 date|agentId 记录状态，重启不会重复调用；失败可随定时器在十分钟后重试。
 */
async function harvestPartnerMoodsForDay({ day, range, userName, messages = null, force = false, automatic = false } = {}) {
  const data = getData();
  const settings = data.getSettings();
  if (!settings.partnerMoodEnabled) return { ok: true, skipped: true, reason: "disabled" };
  const moodMode = normalizeMoodDiscoveryMode(settings.moodDiscoveryMode);
  if (moodMode === "off") return { ok: true, skipped: true, reason: "mood-disabled" };
  if (!mcInstance) return { ok: false, error: "插件路由未初始化" };

  // 伙伴链的证据靠际遇信号锚定，不能被做册的 per-agent 抽样稀释，所以要用全量料。
  // 上层已取过全量就共用同一批（同一天只取一趟）；单独调用时才自己取。
  let rows;
  let fullRange;
  if (Array.isArray(messages) && messages.length) {
    rows = messages;
    fullRange = range;
  } else {
    const collected = await resolveDayMessages({
      agentsDir: AGENTS_DIR,
      targetDate: day,
      boundaryHour: settings.dayBoundaryHour ?? 4,
      maxMessages: 20000,
      maxMessagesPerAgent: 0,
    });
    rows = Array.isArray(collected.messages) ? collected.messages : [];
    fullRange = collected.range && collected.range.start ? collected.range : range;
  }
  const selected = getSelectedSummaryAgentIds(settings);
  const agentIdSet = new Set();
  if (selected && selected.size > 0) {
    for (const id of selected) {
      const trimmed = String(id || "").trim();
      if (trimmed) agentIdSet.add(trimmed);
    }
  } else if (selected === null) {
    // null=全部伙伴：只处理当天确实有可见消息的伙伴，不给空白日硬造线。
    for (const row of rows) {
      const id = String(row.agentId || "").trim();
      if (id) agentIdSet.add(id);
    }
  }
  if (!agentIdSet.size) return { ok: true, skipped: true, reason: "no-selected" };

  const results = [];
  for (const agentId of agentIdSet) {
    const previous = data.getPartnerMoodHarvestState(day, agentId);
    if (!force && isMoodHarvestTerminal(previous)) {
      results.push({ agentId, ok: true, skipped: true, reason: "already-handled" });
      continue;
    }
    try {
      results.push(await harvestPartnerMoodForAgent({
        day,
        range: fullRange,
        userName,
        rows,
        agentId,
        moodMode,
        force,
        automatic,
        whitelist: MOODS.map((m) => m.label).join("/"),
      }));
    } catch (e) {
      const error = modelChannelErrorHint(e, settings.modelSource || "agent");
      logWarn(`${day} 伙伴心情线 ${agentId} 失败（不影响做册）：${error}`);
      results.push({ agentId, ok: false, error: String(error).slice(0, 300) });
    }
  }
  return { ok: true, results };
}

async function harvestPartnerMoodForAgent({ day, range, userName, rows, agentId, moodMode, force = false, automatic = false, whitelist }) {
  const data = getData();
  const partnerRows = filterPartnerRows(rows, agentId);
  const saveState = async (patch) => {
    try {
      return await data.updatePartnerMoodHarvestState(day, agentId, patch);
    } catch (e) {
      logWarn(`${day} 伙伴心情线状态保存失败：${e?.message || e}`);
      return null;
    }
  };
  // 没有可见消息就没有证据，不为了一张空白情绪线调用模型。
  if (!partnerRows.length) {
    await saveState({ status: "skipped", reason: "no-visible-message", checkedAt: new Date().toISOString() });
    return { ok: true, skipped: true, reason: "no-visible-message", agentId };
  }
  const signals = findPartnerFortuneSignals(rows, agentId);
  // 轻量档只把命中际遇线索的生活日交给模型；细致档没线索也谨慎看上下文。
  if (moodMode === "economical" && !signals.length) {
    await saveState({
      status: "skipped",
      moodMode,
      reason: "no-fortune-signal",
      checkedAt: new Date().toISOString(),
      messageCount: partnerRows.length,
    });
    return { ok: true, skipped: true, reason: "no-fortune-signal", agentId };
  }
  const agentName = readAgentDisplayName(AGENTS_DIR, agentId) || agentId;
  const attemptedAt = new Date().toISOString();
  await saveState({
    status: "running",
    moodMode,
    attemptedAt,
    messageCount: partnerRows.length,
    explicitSignalCount: signals.length,
  });
  const fmtRow = (row) => {
    const ts = new Date(Number(row.ts));
    const stamp = !Number.isNaN(ts.getTime())
      ? `${dateKey(ts)} ${String(ts.getHours()).padStart(2, "0")}:${String(ts.getMinutes()).padStart(2, "0")}`
      : "时间不明";
    return `[${stamp}] ${row.role === "user" ? userName : agentName}：${row.text}`;
  };
  const signalText = signals.length
    ? signals.map((item) => `- ${item.kind}：${item.text}`).join("\n")
    : "（本地没有命中明确际遇线索，细致档位仍可根据上下文谨慎判断）";
  const buildPrompt = (evidenceBudget) => {
    const evidenceText = buildSignalAwareEvidence(partnerRows, signals, fmtRow, evidenceBudget);
    const prompt =
      `你是拾光记的日子整理员。现在生活日 ${day}（从 ${range.start.toLocaleString("zh-CN")} 到 ${range.end.toLocaleString("zh-CN")}）已翻篇，请根据下面的可见对话，为「伙伴：${agentName}」整理当天的际遇，生成“自动发现候选”，不要把候选说成确定的心理事实。\n\n` +
      `本地零 Token 预筛命中的际遇线索（praise=被夸被谢、rebuke=被凶被嫌、self=ta 自己表达了感受；只是线索，不代表最终判断）：\n${signalText}\n\n` +
      `当天可见对话（只含 ${agentName} 与 ${userName} 的往来；方括号内是消息真实时间；“我”是 ${userName}）：\n${evidenceText || "（没有可用对话文字）"}\n\n` +
      `请只输出一个 JSON 数组，不要任何其他文字。每条候选使用以下字段：\n` +
      `[{ "mood": "情绪词", "segment": "上午|下午|晚上", "observedAt": "从消息方括号原样抄回的 YYYY-MM-DD HH:MM；无法确认就填空", "certainty": "clear|possible|uncertain", "evidenceType": "explicit|context", "evidence": "从对话原样摘出的短句；无法原样找到就填空", "why": "一句带不确定语气的推测，写清是哪种际遇（被夸/被谢/被凶/被晾/被需要/ta 自己表达了感受）；猜不出就填空" }]\n\n` +
      `规则：\n` +
      `- mood 只能从这些词里选：${whitelist}；选不出来就不输出那条。\n` +
      `- 只判断“${agentName}”这一方的感受，且依据只能是 ta 那天的际遇：被夸、被谢、被凶、被晾、被需要，或 ta 自己明确说出的感受。\n` +
      `- ta 的服务性回应不算情绪：ta 安抚${userName}、说“我理解你”“别担心”这类共情话，不能推出 ta 自己难过或担心。\n` +
      `- segment 只填“上午/下午/晚上”；没有足够线索时可以填空，系统会把它记成宽泛的白天候选。\n` +
      `- observedAt 只有在能和某条真实消息时间逐字对应时才填写，不能根据语义猜一个时间；无法对应就留空。\n` +
      `- certainty 只能用 clear、possible、uncertain，不要输出 0-100 的心理分数。context 推测优先用 possible 或 uncertain。\n` +
      `- evidence 必须是对话里的连续短摘录（“我”夸 ta / 凶 ta 的话，或 ta 自己的原话都行），找不到原文就留空；why 可以为空，绝不硬安现实原因。\n` +
      `- 没有可辨认际遇就输出 []，宁可少不要硬凑。`;
    return { prompt, evidenceText };
  };
  let promptData = buildPrompt(SUMMARY_EVIDENCE_PRIMARY_CHARS);
  let raw = "";
  let lastError = null;
  for (const evidenceBudget of [SUMMARY_EVIDENCE_PRIMARY_CHARS, SUMMARY_EVIDENCE_FALLBACK_CHARS]) {
    if (lastError && !isSummaryPromptSizeError(lastError)) break;
    if (automatic && evidenceBudget !== SUMMARY_EVIDENCE_PRIMARY_CHARS
      && !(lastError && isSummaryPromptSizeError(lastError))) break;
    if (evidenceBudget !== SUMMARY_EVIDENCE_PRIMARY_CHARS) promptData = buildPrompt(evidenceBudget);
    try {
      raw = await mcInstance.sample([{ role: "user", content: promptData.prompt }], {
        maxTokens: summarySampleTokens(data.getSettings(), 700),
        temperature: 0.3,
        timeoutMs: 45000,
        callPurpose: "partner-mood-discovery",
        reasoningLevel: "off",
        // 保留一次同模型空正文重试；通道真的坏掉时由日级退避兜底。
      });
      await recordThinkingUnstoppable(data, mcInstance.lastDiagnostics);
      if (!String(raw || "").trim() && automatic) break;
      lastError = null;
      break;
    } catch (e) {
      await recordThinkingUnstoppable(data, mcInstance.lastDiagnostics);
      lastError = e;
    }
  }
  if (lastError) {
    const error = modelChannelErrorHint(lastError, data.getSettings().modelSource || "agent");
    await saveState({ status: "failed", moodMode, attemptedAt, finishedAt: new Date().toISOString(), error: String(error).slice(0, 300) });
    return { ok: false, error, agentId };
  }
  if (!String(raw || "").trim()) {
    const error = modelChannelErrorHint("模型未回复正文", data.getSettings().modelSource || "agent");
    await saveState({ status: "failed", moodMode, attemptedAt, finishedAt: new Date().toISOString(), error: String(error).slice(0, 300) });
    return { ok: false, error, agentId };
  }
  const allowedObservedAt = partnerRows.filter((row) => Number.isFinite(Number(row.ts))).map((row) => row.ts);
  const parsedMood = parseMoodOutputWithDiagnostics(raw, {
    day,
    now: new Date(),
    allowedObservedAt,
    evidenceSourceText: promptData.evidenceText,
  });
  const modelCandidates = parsedMood.entries;
  const fallbackCandidate = modelCandidates.length ? null : buildPartnerFallbackMood(signals);
  const candidates = fallbackCandidate ? [fallbackCandidate] : modelCandidates;
  const parseDiag = parsedMood.diagnostics;
  logInfo(`${day} 伙伴情绪回包诊断（${agentId}）：空=${parseDiag.rawEmpty ? "是" : "否"} 围栏=${parseDiag.fenced ? "是" : "否"} 数组=${parseDiag.array ? "是" : "否"} 对象=${parseDiag.object ? "是" : "否"} 原始条目=${parseDiag.rawItemCount} 对象条目=${parseDiag.objectItemCount} 无效情绪=${parseDiag.invalidMoodCount} 模型接受=${parseDiag.acceptedCount} 兜底=${fallbackCandidate ? "是" : "否"} 精确时刻=${parseDiag.exactTimeCount} 证据匹配=${parseDiag.evidenceMatchedCount}/${parseDiag.evidenceProvidedCount}`);
  // 伙伴链没有手动亲笔；当天自动走严格口径（同段同情绪去重，只留能站住的候选）；
  // 历史补档（force=true）走宽松口径：同段不同情绪允许共存，一天的情绪起伏不被砍平。
  const merged = mergeMoodEntries([], candidates, { lenient: !!force });
  // 本次成功整理出的空结果也要写回，清掉旧候选，避免重跑后残留过期心情。
  await data.replacePartnerDayMoods(day, agentId, merged);
  await saveState({
    status: "completed",
    moodMode,
    attemptedAt,
    finishedAt: new Date().toISOString(),
    candidateCount: candidates.length,
    retainedAutoCount: merged.length,
    messageCount: partnerRows.length,
    explicitSignalCount: signals.length,
  });
  return { ok: true, agentId, agentName, candidateCount: candidates.length, modelCandidateCount: modelCandidates.length, fallbackCount: fallbackCandidate ? 1 : 0, autoCount: merged.length };
}

// ── 拾性（性格补全）：日采观察 + 周归纳 ──
// 与心情线的关系：心情线记「这天 ta 经历了什么」，拾性记「ta 反复怎么做」。
// 与心情线的差别还有一条底线：拾性永远不注入任何对话（除非用户单独打开注入开关），
// 现阶段只记账、只展示，不反过来影响伙伴。

const XINGJI_ROLLUP_EVERY_DAYS = 7;
const XINGJI_FORCE_ROLLUP_PENDING = 12;
const XINGJI_MIN_PENDING = 3;

async function harvestXingjiForDay({ day, range, userName, messages = null, force = false } = {}) {
  const data = getData();
  const settings = data.getSettings();
  if (settings.xingjiEnabled !== true) return { ok: true, skipped: true, reason: "disabled" };
  if (!mcInstance) return { ok: false, error: "插件路由未初始化" };
  // 日级幂等：自动定时器会反复来问，一天只真正跑一趟；手动 force 才重跑。
  const dayState = data.getXingjiHarvestState(day, "__day__");
  if (!force && dayState && dayState.status === "completed") {
    return { ok: true, skipped: true, reason: "already-handled" };
  }

  // 拾性只看行为反应，不需要全量消息；上层已取过就共用，单独调用时才自己取一趟。
  let rows;
  let fullRange = range;
  if (Array.isArray(messages) && messages.length) {
    rows = messages;
  } else {
    const collected = await resolveDayMessages({
      agentsDir: AGENTS_DIR,
      targetDate: day,
      boundaryHour: settings.dayBoundaryHour ?? 4,
      maxMessages: 20000,
      maxMessagesPerAgent: 0,
    });
    rows = Array.isArray(collected.messages) ? collected.messages : [];
    fullRange = collected.range && collected.range.start ? collected.range : range;
  }

  const agentIds = new Set();
  for (const row of rows) {
    const id = String(row?.agentId || "").trim();
    if (id && isUserFacingAgentId(id)) agentIds.add(id);
  }
  if (!agentIds.size) return { ok: true, skipped: true, reason: "no-agent" };

  // 通用习惯一天算一次，所有人共用：同一句式在多个伙伴身上都高频，就是模型习惯，不是性格。
  const genericHabits = resolveGenericHabits(buildStyleProfiles(rows));

  const results = [];
  for (const agentId of agentIds) {
    try {
      results.push(await harvestXingjiForAgent({ day, range: fullRange, userName, rows, agentId, force, genericHabits }));
    } catch (e) {
      const error = modelChannelErrorHint(e, settings.modelSource || "agent");
      logWarn(`${day} 拾性观察 ${agentId} 失败（不影响做册）：${error}`);
      results.push({ agentId, ok: false, error: String(error).slice(0, 300) });
    }
  }
  // 不管成败都落下日级终态：否则自动定时器会拿同一批料反复撞同一个失败端点。
  try {
    await data.updateXingjiHarvestState(day, "__day__", {
      status: "completed",
      agentCount: agentIds.size,
      recorded: results.filter((item) => item.ok && !item.skipped).length,
      failed: results.filter((item) => item.ok === false).length,
      checkedAt: new Date().toISOString(),
    });
  } catch (e) {
    logWarn(`${day} 拾性日级状态保存失败：${e?.message || e}`);
  }
  return { ok: true, results };
}

async function harvestXingjiForAgent({ day, range, userName, rows, agentId, force = false, events: presetEvents = null, genericHabits = null }) {
  const data = getData();
  const saveState = async (patch) => {
    try {
      return await data.updateXingjiHarvestState(day, agentId, patch);
    } catch (e) {
      logWarn(`${day} 拾性状态保存失败：${e?.message || e}`);
      return null;
    }
  };
  const previous = data.getXingjiHarvestState(day, agentId);
  if (!force && previous && ["completed", "skipped"].includes(previous.status)) {
    return { ok: true, skipped: true, reason: "already-handled", agentId };
  }

  // 补档走全量扫描时直接给事件卡，不用再读一遍会话。
  const events = Array.isArray(presetEvents) ? presetEvents : findCharacterEvents(rows || [], agentId);
  if (!events.length) {
    await saveState({ status: "skipped", reason: "no-event", checkedAt: new Date().toISOString() });
    return { ok: true, skipped: true, reason: "no-event", agentId };
  }

  const agentName = readAgentDisplayName(AGENTS_DIR, agentId) || agentId;
  // 设定只当「已经写过什么」的排除清单，不往档案里搬。
  const baseline = readAgentPersonaBaseline(AGENTS_DIR, agentId);
  const prompt = buildObservationPrompt({
    agentName,
    userName,
    day,
    eventsText: formatEventsForPrompt(events),
    identityText: baseline.text,
    genericNote: formatGenericHabitsNote(genericHabits),
  });

  const attemptedAt = new Date().toISOString();
  await saveState({ status: "running", eventCount: events.length, attemptedAt, baselineFiles: baseline.files });

  const raw = await mcInstance.sample([{ role: "user", content: prompt }], {
    maxTokens: 700,
    temperature: 0.3,
    timeoutMs: 45000,
    callPurpose: "xingji-observation",
    reasoningLevel: "off",
  });
  await recordThinkingUnstoppable(data, mcInstance.lastDiagnostics);

  // 证据校验的原文范围：优先用事件卡本身。模型只能从卡片里摘，摘到卡外的直接丢。
  const sourceText = Array.isArray(presetEvents) && presetEvents.length
    ? presetEvents.map((item) => `${item.userText || ""}\n${item.replyText || ""}`).join("\n")
    : (rows || []).filter((row) => String(row?.agentId || "") === agentId).map((row) => String(row.text || "")).join("\n");
  const parsed = parseObservationOutput(raw, { sourceText });
  const nowIso = new Date().toISOString();
  const observations = parsed.map((item, index) => ({
    id: `${day}-${agentId}-${index}-${Date.now().toString(36)}`,
    day,
    agentId,
    ...item,
    observedAt: nowIso,
  }));
  if (observations.length) await data.addXingjiObservations(agentId, observations);
  await saveState({
    status: "completed",
    eventCount: events.length,
    observationCount: observations.length,
    finishedAt: nowIso,
  });
  if (observations.length) {
    logInfo(`${day} 拾性观察（${agentName}）：筛到 ${events.length} 个瞬间，记下 ${observations.length} 条观察`);
  }
  return { ok: true, agentId, agentName, eventCount: events.length, observationCount: observations.length };
}

/**
 * 周归纳：把攒下的观察归成条目。
 * 门槛：至少 3 条观察、距上次归纳满 7 天；攒到 12 条时提前归一次，避免待归纳堆积。
 */
async function rollupXingjiForAgent({ agentId, force = false } = {}) {
  const data = getData();
  if (!mcInstance) return { ok: false, error: "插件路由未初始化" };
  const profile = data.getXingjiProfile(agentId);
  const pending = profile.pending;
  if (!pending.length) return { ok: true, skipped: true, reason: "no-pending", agentId };

  const lastRollup = profile.lastRollupAt ? new Date(profile.lastRollupAt) : null;
  const daysSince = lastRollup && !Number.isNaN(lastRollup.getTime())
    ? (Date.now() - lastRollup.getTime()) / 86400000
    : Number.POSITIVE_INFINITY;
  if (!force && pending.length < XINGJI_MIN_PENDING) {
    return { ok: true, skipped: true, reason: "not-enough-observations", agentId, pending: pending.length };
  }
  if (!force && daysSince < XINGJI_ROLLUP_EVERY_DAYS && pending.length < XINGJI_FORCE_ROLLUP_PENDING) {
    return { ok: true, skipped: true, reason: "too-soon", agentId, pending: pending.length };
  }

  const agentName = readAgentDisplayName(AGENTS_DIR, agentId) || agentId;
  const userName = readHanaUserName() || "对方";
  // 被用户拉掉的条目不再喂给模型：否则模型可能 merge 回去，观察被吃掉，条目却仍是 rejected。
  const activeEntries = profile.entries.filter((entry) => entry?.status !== "rejected");
  const prompt = buildRollupPrompt({
    agentName,
    userName,
    observations: pending,
    existingEntries: activeEntries,
  });

  const raw = await mcInstance.sample([{ role: "user", content: prompt }], {
    // 900 在 6 条中文条目时正好卡在截断边缘；截断的 JSON 会整批解析失败，
    // 表面上像「观察归不出条目」，实际是输出被切掉了。留足余量。
    maxTokens: 1800,
    temperature: 0.25,
    timeoutMs: 45000,
    callPurpose: "xingji-rollup",
    reasoningLevel: "off",
  });
  await recordThinkingUnstoppable(data, mcInstance.lastDiagnostics);

  const items = parseRollupOutput(raw, { observations: pending });
  const consumedIds = new Set();
  for (const item of items) {
    for (const index of item.observationIndexes) {
      const observation = pending[index - 1];
      if (observation?.id) consumedIds.add(String(observation.id));
    }
  }

  if (!items.length) {
    // 模型说这批观察归不成条目：不动档案，但把时间戳往后挪，免得每轮都重试。
    await data.saveXingjiRollup(agentId, { entries: profile.entries, consumedIds: [], rolledAt: new Date().toISOString() });
    logWarn(`拾性归纳（${agentName}）：模型回了 ${String(raw || "").length} 字，没解析出条目；观察继续留着`);
    return { ok: true, skipped: true, reason: "no-entry", agentId, pending: pending.length, remaining: pending.length };
  }

  const entries = applyRollup(activeEntries, items, pending);
  const rejectedEntries = profile.entries.filter((entry) => entry?.status === "rejected");
  const savedEntries = [...entries, ...rejectedEntries];
  await data.saveXingjiRollup(agentId, { entries: savedEntries, consumedIds: [...consumedIds], rolledAt: new Date().toISOString() });
  const visible = savedEntries.filter((entry) => isVisibleEntry(entry)).length;
  const remaining = data.getXingjiProfile(agentId).pending.length;
  logInfo(`拾性归纳（${agentName}）：消费 ${consumedIds.size} 条观察，条目共 ${entries.length} 条，其中已经长成的 ${visible} 条`);
  return { ok: true, agentId, agentName, entryCount: entries.length, visible, consumed: consumedIds.size, remaining };
}

// ── 全量扫描：一次读完所有会话（含 archived/bridge），直接蒸馏成按天分桶的事件卡 ──
// 宿主 session:list 不返回 archived 里的会话；如果只走总线，用户归档过的历史会被整段漏掉。
// 直接按 agents/<id>/sessions 下的 .jsonl 枚举，顶层的 session-meta 隐私过滤仍然保留。
let xingjiBusRequest = null;

async function scanAllSessionsForXingji({ onProgress } = {}) {
  const files = listAllSessionFiles({ agentsDir: AGENTS_DIR });
  if (!files.length) {
    // App 沙箱里 fs 碰不到 Hana 家目录，退回宿主接口；能列到活跃+归档，但只有活跃会话能读正文。
    const existing = getData().getXingjiScanSummary();
    if (existing && existing.dayCount) {
      logWarn("拾性扫描：App 环境读不到会话文件，沿用已有全量预扫结果");
      return {
        buckets: null,
        sessionCount: existing.sessionCount,
        eventCount: existing.eventCount,
        reuseExisting: true,
      };
    }
    logWarn("拾性扫描：App 环境读不到会话文件，退回宿主接口，本次只覆盖活跃会话");
    return scanSessionsViaBus({ onProgress });
  }
  const buckets = {};
  let eventCount = 0;
  let readCount = 0;
  let index = 0;

  for (const file of files) {
    index += 1;
    const agentId = String(file?.agentId || "").trim();
    const sessionPath = String(file?.sessionPath || "").trim();
    if (!agentId || !sessionPath || !isUserFacingAgentId(agentId)) continue;
    let raw = "";
    try {
      raw = await fs.promises.readFile(sessionPath, "utf-8");
    } catch {
      continue;
    }
    readCount += 1;
    const rows = [];
    for (const line of raw.split("\n")) {
      if (!line) continue;
      let entry = null;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry?.type !== "message" || !entry.message || !entry.timestamp) continue;
      if (entry.message.display === false) continue;
      const ts = new Date(entry.timestamp);
      if (Number.isNaN(ts.getTime())) continue;
      const role = entry.message.role;
      if (role !== "user" && role !== "assistant") continue;
      const text = extractMessageText(entry.message.content);
      if (!text || isSyntheticSummaryText(text)) continue;
      rows.push({ ts: ts.getTime(), role, agentId, text: text.slice(0, 500) });
    }

    for (const item of findCharacterEvents(rows, agentId)) {
      if (!item.day) continue;
      const dayMap = buckets[item.day] || (buckets[item.day] = {});
      const list2 = dayMap[agentId] || (dayMap[agentId] = []);
      list2.push(item);
      eventCount += 1;
    }
    if (typeof onProgress === "function" && (index % 20 === 0 || index === files.length)) {
      onProgress(index, files.length, eventCount);
    }
    // 顺序读也要给事件循环让路，别让两千多个文件的扫描把页面和接口卡死。
    if (index % 20 === 0) await new Promise((resolve) => setImmediate(resolve));
  }

  // 一个会话只出一部分，多个会话合到同一天会超；每个桶再裁一次。
  for (const day of Object.keys(buckets)) {
    for (const agentId of Object.keys(buckets[day])) {
      buckets[day][agentId] = capEventList(buckets[day][agentId], 8);
    }
  }
  return { buckets, sessionCount: readCount, eventCount };
}

/** App 沙箱的退路：走宿主 session:list + session:entries，只覆盖能读正文的活跃会话。 */
async function scanSessionsViaBus({ onProgress } = {}) {
  if (typeof xingjiBusRequest !== "function") throw new Error("宿主会话接口不可用");
  const list = await xingjiBusRequest("session:list", { scope: "all", lifecycle: "all" });
  const sessions = Array.isArray(list?.sessions) ? list.sessions : [];
  const buckets = {};
  let eventCount = 0;
  let readCount = 0;
  let index = 0;
  for (const row of sessions) {
    index += 1;
    const agentId = String(row?.agentId || "").trim();
    if (!agentId || !isUserFacingAgentId(agentId)) continue;
    const sessionId = String(row?.sessionId || row?.id || "").trim();
    const sessionPath = String(row?.path || "").trim();
    if (!sessionId && !sessionPath) continue;
    let detail = null;
    try {
      detail = await xingjiBusRequest("session:entries", {
        ...(sessionId ? { sessionId } : {}),
        ...(sessionPath ? { sessionPath } : {}),
        scope: "all",
      });
    } catch {
      continue;
    }
    readCount += 1;
    const rows = [];
    for (const entry of Array.isArray(detail?.entries) ? detail.entries : []) {
      if (entry?.type !== "message" || !entry?.message || !entry.timestamp) continue;
      if (entry.message.display === false) continue;
      const ts = new Date(entry.timestamp);
      if (Number.isNaN(ts.getTime())) continue;
      const role = entry.message.role;
      if (role !== "user" && role !== "assistant") continue;
      const text = extractMessageText(entry.message.content);
      if (!text || isSyntheticSummaryText(text)) continue;
      rows.push({ ts: ts.getTime(), role, agentId, text: text.slice(0, 500) });
    }
    for (const item of findCharacterEvents(rows, agentId)) {
      if (!item.day) continue;
      const dayMap = buckets[item.day] || (buckets[item.day] = {});
      const list2 = dayMap[agentId] || (dayMap[agentId] = []);
      list2.push(item);
      eventCount += 1;
    }
    if (typeof onProgress === "function" && (index % 20 === 0 || index === sessions.length)) {
      onProgress(index, sessions.length, eventCount);
    }
  }
  for (const day of Object.keys(buckets)) {
    for (const agentId of Object.keys(buckets[day])) {
      buckets[day][agentId] = capEventList(buckets[day][agentId], 8);
    }
  }
  return { buckets, sessionCount: readCount, eventCount };
}

// ── 拾性历史补档（后台任务：只补观察与归纳，不碰做册总结）──
// 与实时链的唯一差别是 force：历史日子已经有日级状态，不 force 会被跳过。

let activeXingjiJobPromise = null;
const activeXingjiRollups = new Set();

/** 盘上的活跃任务如果已经没有内存里的 Promise 在跑，就是 App 重载留下的孤任务。 */
async function markOrphanedXingjiJob(data) {
  const job = data.getXingjiJob();
  if (!job || activeXingjiJobPromise || !["queued", "running", "scanning"].includes(job.status)) return job;
  const updated = await data.updateXingjiJob({
    status: "interrupted",
    phase: job.phase || "scan",
    error: "补记被中断了（App 重载或关闭）",
    interruptedAt: new Date().toISOString(),
  });
  logWarn(`拾性补档：发现中断任务 ${updated?.id || job.id || ""}`);
  return updated;
}

function startXingjiJob(jobId) {
  if (activeXingjiJobPromise) return activeXingjiJobPromise;
  activeXingjiJobPromise = processXingjiJob(jobId).finally(() => {
    activeXingjiJobPromise = null;
  });
  return activeXingjiJobPromise;
}

async function processXingjiJob(jobId) {
  const data = getData();
  const job = data.getXingjiJob();
  if (!job || job.id !== jobId) return null;

  // 第一阶段：全量扫一遍会话，蒸馏成事件卡。纯本地读取，不花模型费。
  // 维护模式可以用已经写好的预扫结果跳过这一阶段（App 沙箱读不到归档目录时用）。
  if (job.skipScan === true) {
    const summary = data.getXingjiScanSummary();
    if (!summary || !summary.dayCount) {
      await data.updateXingjiJob({ status: "failed", phase: "scan", error: "还没有可用的扫描结果" });
      return null;
    }
    await data.updateXingjiJob({
      status: "running",
      phase: "model",
      scanProgress: { index: summary.dayCount, total: summary.dayCount, events: summary.eventCount },
    });
    logInfo(`拾性补档：使用预扫结果（${summary.dayCount} 天，${summary.eventCount} 张事件卡）`);
  } else {
    await data.updateXingjiJob({ status: "scanning", phase: "scan", scanProgress: { index: 0, total: 0, events: 0 } });
    let scanned = null;
    try {
      scanned = await scanAllSessionsForXingji({
        onProgress: (index, total, events) => {
          data.updateXingjiJob({ scanProgress: { index, total, events } }).catch(() => {});
        },
      });
      if (scanned.reuseExisting) {
        logInfo(`拾性补档：沿用已有预扫结果（${scanned.sessionCount} 个会话，${scanned.eventCount} 张事件卡）`);
      } else {
        await data.saveXingjiScan({
          days: scanned.buckets,
          scannedAt: new Date().toISOString(),
          sessionCount: scanned.sessionCount,
          eventCount: scanned.eventCount,
        });
        logInfo(`拾性全量扫描完成：读 ${scanned.sessionCount} 个会话，蒸馏出 ${scanned.eventCount} 张事件卡`);
      }
    } catch (e) {
      const error = String(e?.message || e).slice(0, 300);
      logWarn(`拾性全量扫描失败：${error}`);
      await data.updateXingjiJob({ status: "failed", phase: "scan", error });
      return null;
    }
  }

  // 第二阶段：只读桶、调模型，不再碰原文。
  await data.updateXingjiJob({ status: "running", phase: "model" });
  const userName = readHanaUserName() || "对方";
  const done = [];
  const failed = [];
  for (const date of job.dates) {
    await data.updateXingjiJob({ currentDate: date });
    const byAgent = data.getXingjiScanDay(date);
    const agentIds = Object.keys(byAgent);
    if (!agentIds.length) {
      done.push(date);
      continue;
    }
    // 补档时手上只有筛过的事件卡，没有原文。事件卡是稀有信号、不是全量发言，
    // 拿它算“加粗率”没有统计意义，所以这里不伪装实测，统一走内置基线。
    const genericHabits = resolveGenericHabits([]);
    for (const agentId of agentIds) {
      try {
        const result = await harvestXingjiForAgent({ day: date, userName, agentId, events: byAgent[agentId], genericHabits });
        if (result?.ok === false) failed.push({ date, agentId, error: String(result.error || "失败").slice(0, 200) });
      } catch (e) {
        failed.push({ date, agentId, error: String(e?.message || e).slice(0, 200) });
      }
    }
    done.push(date);
    await data.updateXingjiJob({ done: done.slice(), failed: failed.slice() });
  }
  // 补齐后再统一归纳一次，不按七天节奏等。先换阶段，页面才知道现在不是在逐天看。
  await data.updateXingjiJob({ status: "running", phase: "rollup" });
  for (const agentId of data.listXingjiAgentIds()) {
    try {
      await rollupXingjiForAgent({ agentId, force: true });
    } catch (e) {
      logWarn(`拾性补档归纳 ${agentId} 失败：${e?.message || e}`);
    }
  }
  await data.updateXingjiJob({
    status: "completed",
    currentDate: "",
    finishedAt: new Date().toISOString(),
    done,
    failed,
  });
  logInfo(`拾性补档完成：${done.length} 天处理完，${failed.length} 天失败`);
  return { done, failed };
}

/** 枚举一段日期；超过 180 天直接拒绝，防误传巨大区间烧钱。 */
function enumerateDates(from, to) {
  const start = new Date(`${from}T12:00:00`);
  const end = new Date(`${to}T12:00:00`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) return null;
  const dates = [];
  for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
    dates.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`);
    if (dates.length > 180) return null;
  }
  return dates;
}

// ── 伙伴心情历史补档（后台任务：只补际遇线，不碰做册总结）──

function normalizePartnerMoodDates(value, boundaryHour) {
  const list = Array.isArray(value) ? value : [value];
  const latestFinished = finishedLifeDayKey(new Date(), boundaryHour);
  const dates = [...new Set(list.map((item) => String(item || "").trim()).filter(Boolean))].sort();
  if (!dates.length) return { error: "至少选一天" };
  if (dates.length > PARTNER_MOOD_BACKFILL_MAX_DATES) return { error: `一次最多补 ${PARTNER_MOOD_BACKFILL_MAX_DATES} 天` };
  for (const date of dates) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: `日期格式不对：${date}` };
    const parsed = new Date(`${date}T00:00:00`);
    if (Number.isNaN(parsed.getTime()) || dateKey(parsed) !== date) return { error: `日期无效：${date}` };
    if (date > latestFinished) return { error: `${date} 还没有结束，先选已经过去的日子` };
  }
  return { dates };
}

function decoratePartnerMoodJob(job) {
  if (!job) return null;
  const dates = Array.isArray(job.dates) ? job.dates : [];
  const outcomes = Array.isArray(job.outcomes) ? job.outcomes : [];
  return {
    ...job,
    progress: { done: outcomes.filter((item) => item.status !== "failed").length, total: dates.length },
    failed: outcomes.filter((item) => item.status === "failed").length,
  };
}

function findActivePartnerMoodJob(data) {
  return data.listPartnerMoodJobs(true)[0] || null;
}

function makePartnerMoodJobOutcome(date, result) {
  if (result && result.ok) {
    return { date, status: "completed", count: Number(result.count) || 0, updatedAt: new Date().toISOString() };
  }
  return { date, status: "failed", error: String(result?.error || "这一天没补上").slice(0, 300), updatedAt: new Date().toISOString() };
}

function submitPartnerMoodBackfill(dates) {
  return (partnerMoodSubmitQueue = partnerMoodSubmitQueue.catch(() => {}).then(async () => {
    const data = getData();
    const active = findActivePartnerMoodJob(data);
    if (active) return { ok: false, error: "已经有一项伙伴心情补档在运行", job: decoratePartnerMoodJob(active) };
    const job = await data.createPartnerMoodJob({ dates });
    startPartnerMoodJob(job.id);
    return { ok: true, job: decoratePartnerMoodJob(job) };
  }));
}

function startPartnerMoodJob(jobId) {
  if (activePartnerMoodJobPromise) return activePartnerMoodJobPromise;
  const job = getData().getPartnerMoodJob(jobId);
  if (!job || !PARTNER_MOOD_JOB_ACTIVE_STATUSES.has(job.status)) return null;
  activePartnerMoodJobPromise = processPartnerMoodJob(jobId).finally(() => {
    activePartnerMoodJobPromise = null;
    // 前一个任务结束后，若已有排队任务则继续接起来。
    setTimeout(() => resumePartnerMoodJobs(), 0);
  });
  return activePartnerMoodJobPromise;
}

function resumePartnerMoodJobs() {
  if (activePartnerMoodJobPromise) return;
  const job = getData().listPartnerMoodJobs(true)[0];
  if (job) startPartnerMoodJob(job.id);
}

async function processPartnerMoodJob(jobId) {
  const data = getData();
  let job = data.getPartnerMoodJob(jobId);
  if (!job) return;
  try {
    await data.updatePartnerMoodJob(jobId, { status: "running", currentDate: "", error: "" });
    const settings = data.getSettings();
    const boundary = normalizeBoundaryHour(settings.dayBoundaryHour);
    const userName = readHanaUserName() || "对方";
    for (const date of Array.isArray(job.dates) ? job.dates : []) {
      job = data.getPartnerMoodJob(jobId);
      if (!job) return;
      const outcomes = Array.isArray(job.outcomes) ? job.outcomes : [];
      if (outcomes.some((outcome) => outcome.date === date)) continue;
      await data.updatePartnerMoodJob(jobId, { status: "running", currentDate: date, error: "" });
      let result;
      try {
        // 补档=用户主动翻历史：force=true 强制重扫（忽略幂等），宽松口径保留一天的情绪起伏；
        // 只跑伙伴际遇链，不经过做册流程，已定稿的总结页一个字都不会动。
        const harvest = await harvestPartnerMoodsForDay({ day: date, userName, force: true });
        if (!harvest.ok) {
          result = { ok: false, error: harvest.error || "这一天没补上" };
        } else {
          const finished = (harvest.results || []).filter((r) => r.ok && !r.skipped);
          const counts = finished.map((r) => Number(r.autoCount) || 0);
          result = { ok: true, count: counts.reduce((sum, n) => sum + n, 0), partnerCount: finished.length };
        }
      } catch (e) {
        result = { ok: false, error: e?.message || "这一天没补上" };
      }
      const outcome = makePartnerMoodJobOutcome(date, result);
      job = data.getPartnerMoodJob(jobId);
      if (!job) return;
      const nextOutcomes = [
        ...(Array.isArray(job.outcomes) ? job.outcomes : []).filter((item) => item.date !== date),
        outcome,
      ];
      await data.updatePartnerMoodJob(jobId, {
        status: "running",
        currentDate: "",
        outcomes: nextOutcomes,
        error: outcome.status === "failed" ? outcome.error : "",
      });
    }
    job = data.getPartnerMoodJob(jobId);
    if (!job) return;
    const failed = (job.outcomes || []).filter((outcome) => outcome.status === "failed").length;
    await data.updatePartnerMoodJob(jobId, {
      status: failed ? "completed_with_errors" : "completed",
      currentDate: "",
      error: failed ? `${failed} 天没补上，可以重新发起` : "",
    });
  } catch (e) {
    try {
      await data.updatePartnerMoodJob(jobId, {
        status: "failed",
        currentDate: "",
        error: String(e?.message || "伙伴心情补档任务中断").slice(0, 300),
      });
    } catch {
      // 状态写入也失败时不再抛未处理异常。
    }
  }
}

function registerMoodRoutes(app) {
  // 情绪集合（页面渲染用）
  app.get("/api/moods/meta", async (c) => {
    return c.json({ ok: true, moods: MOODS });
  });

  // 某月的情绪速览（时光册分月回看用：date → 当天 emoji 序列）
  app.get("/api/moods", async (c) => {
    try {
      const url = new URL(c.req.url, "http://localhost");
      const ym = String(url.searchParams.get("month") || "");
      if (!/^\d{4}-\d{2}$/.test(ym)) return c.json({ ok: false, error: "月份格式不对" });
      const data = getData();
      const map = {};
      for (const row of data.listMoods()) {
        if (!String(row.date || "").startsWith(ym)) continue;
        if (!map[row.date]) map[row.date] = [];
        map[row.date].push(decorateMoodEntry(row));
      }
      return c.json({ ok: true, month: ym, days: map });
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "读取失败" });
    }
  });

  // 某天的情绪记录
  app.get("/api/moods/:date", async (c) => {
    const date = c.req.param("date");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return c.json({ ok: false, error: "日期格式不对" });
    return c.json({ ok: true, date, moods: moodEntriesForDate(date), meta: MOODS });
  });

  // 记一笔当下的心情：手动标记，自动落当前时刻分段；date 默认今天
  app.post("/api/moods", async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) || {};
      const date = String(body.date || "").trim() || dateKey(new Date());
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return c.json({ ok: false, error: "日期格式不对" });
      const mood = normalizeMoodId(body.mood);
      if (!mood) return c.json({ ok: false, error: "这个心情不在可选里，换一个吧" });
      const now = new Date();
      const entry = makeManualMood({ mood, segment: segmentOfHour(now.getHours()), reason: body.reason });
      const moods = await getData().addMood(date, entry);
      return c.json({ ok: true, date, moods: moods.map(decorateMoodEntry) });
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "这条心情没记上" });
    }
  });

  // 删除一条（手动可删，手滑不赖账）
  app.delete("/api/moods/:date/:id", async (c) => {
    try {
      const date = c.req.param("date");
      const id = c.req.param("id");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return c.json({ ok: false, error: "日期格式不对" });
      await getData().removeMood(date, id);
      return c.json({ ok: true, date, moods: moodEntriesForDate(date) });
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "没删掉" });
    }
  });

  // 编辑：给手动条目补/改 reason，给自动条目改 note（时间线可编辑）
  app.put("/api/moods/:date/:id", async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) || {};
      const date = c.req.param("date");
      const id = c.req.param("id");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return c.json({ ok: false, error: "日期格式不对" });
      const patch = {};
      if (body.reason !== undefined) patch.reason = String(body.reason || "").trim().slice(0, 200);
      if (body.note !== undefined) patch.note = String(body.note || "").trim().slice(0, 300);
      const updated = await getData().updateMood(date, id, patch);
      if (!updated) return c.json({ ok: false, error: "找不到这条心情" });
      return c.json({ ok: true, mood: decorateMoodEntry(updated), moods: moodEntriesForDate(date) });
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "没改上" });
    }
  });

  // ── 伙伴心情线（独立于用户的 moods，按 agentId 分组）──

  // ── 拾性（性格补全）：只读档案 + 人工纠错 ──
  // 只返回够门槛的条目；不够的留在后台继续攒，不给用户看半成品。
  function decorateXingjiEntry(entry) {
    const evaluated = evaluateEntry(entry);
    return {
      id: entry.id,
      kind: normalizeEntryKind(entry.kind),
      // 跟性格设定的对照：described=设定里写过、ta 做出来了；unwritten=设定里没写、ta 一贯这样。
      // 老档案没有任何带 relation 的证据，这里是空串，界面不标。
      relation: dominantRelation(entry),
      situation: entry.situation || "",
      behavior: entry.behavior || "",
      level: evaluated.level,
      positives: Array.isArray(entry.positives) ? entry.positives.slice() : [],
      negatives: Array.isArray(entry.negatives) ? entry.negatives.slice() : [],
      triggers: entry.triggers || { strong: [], weak: [] },
      stats: {
        positives: evaluated.positives,
        negatives: evaluated.negatives,
        distinctDays: evaluated.distinctDays,
        spanDays: evaluated.spanDays,
      },
      status: entry.status || "active",
      firstSeen: (entry.positives || [])[0]?.date || "",
      lastSeen: (entry.positives || []).slice(-1)[0]?.date || "",
    };
  }

  app.get("/api/xingji", async (c) => {
    try {
      const data = getData();
      const settings = data.getSettings();
      const boundary = normalizeBoundaryHour(settings.dayBoundaryHour);
      const latestFinished = finishedLifeDayKey(new Date(), boundary);
      const scanSummary = typeof data.getXingjiScanSummary === "function" ? data.getXingjiScanSummary() : null;
      const agents = [];
      let totalPending = 0;
      let totalVisible = 0;
      let totalCandidates = 0;
      for (const agentId of data.listXingjiAgentIds()) {
        const profile = data.getXingjiProfile(agentId);
        const visible = profile.entries.filter((entry) => isVisibleEntry(entry));
        const entries = visible.map(decorateXingjiEntry);
        // 还在长、但还没到门槛的条目单独给出来：让用户看见过程，但不把它们算成「看出」。
        const candidates = profile.entries
          .filter((entry) => entry?.status !== "rejected" && !isVisibleEntry(entry))
          .map(decorateXingjiEntry);
        const pendingDays = [...new Set(profile.pending.map((item) => String(item?.day || "").trim()).filter(Boolean))].sort();
        totalPending += profile.pending.length;
        totalVisible += entries.length;
        totalCandidates += candidates.length;
        // 空白也是结果：说清「还在攒」，比硬凑一条强。
        agents.push({
          agentId,
          name: readAgentDisplayName(AGENTS_DIR, agentId) || agentId,
          entries,
          candidates,
          pending: profile.pending.length,
          pendingDays: pendingDays.length,
          pendingFirst: pendingDays[0] || "",
          pendingLast: pendingDays[pendingDays.length - 1] || "",
          lastRollupAt: profile.lastRollupAt,
          waiting: entries.length === 0,
        });
      }
      agents.sort((a, b) => b.entries.length - a.entries.length
        || b.pending - a.pending
        || b.candidates.length - a.candidates.length
        || a.name.localeCompare(b.name));
      return c.json({
        ok: true,
        enabled: settings.xingjiEnabled === true,
        injectionEnabled: settings.xingjiInjectionEnabled === true,
        agents,
        totals: {
          agents: agents.length,
          pending: totalPending,
          visible: totalVisible,
          candidates: totalCandidates,
        },
        thresholds: {
          positives: XINGJI_MIN_POSITIVES,
          distinctDays: XINGJI_MIN_DISTINCT_DAYS,
          likelyPositives: XINGJI_LIKELY_POSITIVES,
          likelyDistinctDays: XINGJI_LIKELY_DISTINCT_DAYS,
          // 偏离是低频事件，门槛单独一档；跨度不再当门槛，只在条目的 stats 里展示。
          deviation: {
            positives: XINGJI_DEVIATION_MIN_POSITIVES,
            distinctDays: XINGJI_DEVIATION_MIN_DISTINCT_DAYS,
            likelyPositives: XINGJI_DEVIATION_LIKELY_POSITIVES,
            likelyDistinctDays: XINGJI_DEVIATION_LIKELY_DISTINCT_DAYS,
          },
        },
        injectMaxEntries: XINGJI_INJECT_MAX_ENTRIES,
        range: {
          earliest: scanSummary?.firstDay || "",
          latest: latestFinished,
        },
      });
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "读取失败" });
    }
  });

  // 人工纠错：她说「这条不对」就拉黑，或者直接改描述。拉黑不删证据，留着可回溯。
  app.post("/api/xingji/entry", async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) || {};
      const agentId = String(body.agentId || "").trim();
      const entryId = String(body.entryId || "").trim();
      if (!agentId || !entryId) return c.json({ ok: false, error: "缺少伙伴或条目" });
      const action = String(body.action || "").trim();
      const data = getData();
      let patch = null;
      if (action === "reject") {
        patch = { status: "rejected", rejectedAt: new Date().toISOString(), rejectedReason: String(body.reason || "").slice(0, 200) };
      } else if (action === "edit") {
        const behavior = String(body.behavior || "").trim().slice(0, 120);
        const situation = String(body.situation || "").trim().slice(0, 120);
        if (!behavior && !situation) return c.json({ ok: false, error: "改什么都没填" });
        patch = {};
        if (behavior) patch.behavior = behavior;
        if (situation) patch.situation = situation;
        patch.editedByUser = true;
      } else {
        return c.json({ ok: false, error: "动作不对" });
      }
      const updated = await data.updateXingjiEntry(agentId, entryId, patch);
      if (!updated) return c.json({ ok: false, error: "没找到这条" });
      await data.appendXingjiLog({ agentId, entryId, type: `entry-${action}`, detail: patch.rejectedReason || patch.behavior || "" });
      return c.json({ ok: true, entry: decorateXingjiEntry(updated) });
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "保存失败" });
    }
  });

  // 手动归纳一次：不等周节奏，想看看现在能归出什么的时候用。
  app.post("/api/xingji/rollup", async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) || {};
      const agentId = String(body.agentId || "").trim();
      if (!agentId) return c.json({ ok: false, error: "缺少伙伴" });
      if (activeXingjiRollups.has(agentId)) return c.json({ ok: false, error: "正在整理这位伙伴，等一下" });
      activeXingjiRollups.add(agentId);
      try {
        const result = await rollupXingjiForAgent({ agentId, force: true });
        return c.json({ ok: true, result });
      } finally {
        activeXingjiRollups.delete(agentId);
      }
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "归纳失败" });
    }
  });

  // __shiguangji-app_DEV_ONLY__
  // 调试用：把一段现成提示词交给当前模型通道跑一次，只看输出。
  // 只在本地研究阶段用，不对外暴露、不写任何账；发布打包时整块剔除。
  app.post("/api/xingji/debug-sample", async (c) => {
    try {
      if (!mcInstance) return c.json({ ok: false, error: "插件路由未初始化" });
      const body = (await c.req.json().catch(() => ({}))) || {};
      const prompt = String(body.prompt || "");
      if (!prompt) return c.json({ ok: false, error: "缺 prompt" });
      const raw = await mcInstance.sample([{ role: "user", content: prompt }], {
        maxTokens: Number(body.maxTokens) || 2000,
        temperature: 0.2,
        timeoutMs: 90000,
        callPurpose: "xingji-debug-sample",
        reasoningLevel: "off",
      });
      return c.json({ ok: true, raw });
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "调用失败" });
    }
  });
  // __shiguangji-app_DEV_ONLY_END__

  // 导入预扫结果：App 沙箱读不到归档会话时，在外部用同一套 lib 扫完再送进来。
  // 只存按天分桶的事件卡，不存原文；与页面内扫描写的是同一个字段。
  app.post("/api/xingji/scan-import", async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) || {};
      const days = body.days && typeof body.days === "object" ? body.days : null;
      if (!days || !Object.keys(days).length) return c.json({ ok: false, error: "没有可导入的扫描结果" });
      const saved = await getData().saveXingjiScan({
        days,
        scannedAt: String(body.scannedAt || new Date().toISOString()),
        sessionCount: Number(body.sessionCount) || 0,
        eventCount: Number(body.eventCount) || 0,
      });
      logInfo(`拾性预扫导入：${saved.dayCount} 天，${Number(body.eventCount) || 0} 张事件卡`);
      return c.json({ ok: true, dayCount: saved.dayCount });
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "导入失败" });
    }
  });

  // 清空拾性重跑：把条目、观察、事件卡、日采完成标记一起清掉。
  // 只给「换了筛选规则要重新跑一遍」这种场合用，不动做册、心情线和其他数据。
  // 默认只清拾性自己的账（xingji.dat），settings 与心情线一概不碰。
  app.post("/api/xingji/reset", async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) || {};
      if (body.confirm !== true) return c.json({ ok: false, error: "这个操作会清空全部拾性档案，需要 confirm: true" });
      const job = getData().getXingjiJob();
      if (job && ["queued", "running", "scanning"].includes(job.status)) {
        return c.json({ ok: false, error: "还有一项拾性补档在跑，等它结束或者先让它停下" });
      }
      const result = await getData().resetXingji();
      logWarn(`拾性重跑：档案已清空（条目 ${result.entries} 条、观察 ${result.pending} 条、事件卡 ${result.scanDays} 天）`);
      return c.json({ ok: true, result });
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "清空失败" });
    }
  });

  // 历史补档：从某天补到某天，只补拾性，不碰做册总结。后台串行跑，不卡页面。
  app.post("/api/xingji/backfill", async (c) => {
    try {
      logInfo("拾性补档：收到启动请求");
      const body = (await c.req.json().catch(() => ({}))) || {};
      const settings = getData().getSettings();
      if (settings.xingjiEnabled !== true) return c.json({ ok: false, error: "先在设置里打开「拾性」" });
      const boundary = normalizeBoundaryHour(settings.dayBoundaryHour);
      const latestFinished = finishedLifeDayKey(new Date(), boundary);

      let dates = [];
      if (Array.isArray(body.dates) && body.dates.length) {
        dates = [...new Set(body.dates.map((d) => String(d || "").trim()).filter(Boolean))].sort();
      } else {
        const from = String(body.from || "").trim() || "2026-05-01";
        const to = String(body.to || "").trim() || latestFinished;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
          return c.json({ ok: false, error: "日期格式不对" });
        }
        const enumerated = enumerateDates(from, to);
        if (!enumerated) return c.json({ ok: false, error: "日期区间不对，或者超过 180 天" });
        dates = enumerated;
      }
      const invalid = dates.find((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d) || d > latestFinished);
      if (invalid) return c.json({ ok: false, error: `${invalid} 还没结束，只能补已经翻篇的日子` });

      const data = getData();
      await markOrphanedXingjiJob(data);
      const job = await data.createXingjiJob({ dates, skipScan: body.skipScan === true });
      logInfo(`拾性补档：任务已建（${dates.length} 天，${dates[0] || ""} → ${dates[dates.length - 1] || ""}）`);
      startXingjiJob(job.id);
      return c.json({ ok: true, job });
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "补档没启动起来" });
    }
  });

  app.get("/api/xingji/job", async (c) => {
    try {
      const data = getData();
      let job = data.getXingjiJob();
      // 内存里的任务随 App 重载消失，盘上的状态却会停在 running/scanning。
      // 这里没有活跃 Promise 就是真实的孤任务，先标记中断，页面才能给「接着补」的出口。
      job = await markOrphanedXingjiJob(data);
      return c.json({ ok: true, job });
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "读取失败" });
    }
  });

  // 某月伙伴心情速览：{ date: { agentId: [decorated entries] } }，附 agents 名映射
  app.get("/api/partner-moods", async (c) => {
    try {
      const url = new URL(c.req.url, "http://localhost");
      const ym = String(url.searchParams.get("month") || "");
      if (!/^\d{4}-\d{2}$/.test(ym)) return c.json({ ok: false, error: "月份格式不对" });
      const data = getData();
      const days = {};
      const agentIds = new Set();
      for (const row of data.listPartnerMoods()) {
        if (!String(row.date || "").startsWith(ym)) continue;
        if (!days[row.date]) days[row.date] = {};
        if (!days[row.date][row.agentId]) days[row.date][row.agentId] = [];
        days[row.date][row.agentId].push(decorateMoodEntry(row));
        agentIds.add(row.agentId);
      }
      const agents = {};
      for (const agentId of agentIds) agents[agentId] = readAgentDisplayName(AGENTS_DIR, agentId) || agentId;
      return c.json({ ok: true, month: ym, days, agents });
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "读取失败" });
    }
  });

  // 某天伙伴心情：{ agentId: [decorated] }（心情线页"看这天"与并行曲线用）
  app.get("/api/partner-moods/:date", async (c) => {
    try {
      const date = c.req.param("date");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return c.json({ ok: false, error: "日期格式不对" });
      const data = getData();
      const byAgent = data.getPartnerDayMoods(date);
      const partners = {};
      const agents = {};
      for (const agentId of Object.keys(byAgent)) {
        partners[agentId] = byAgent[agentId].map(decorateMoodEntry);
        agents[agentId] = readAgentDisplayName(AGENTS_DIR, agentId) || agentId;
      }
      return c.json({ ok: true, date, partners, agents, meta: MOODS });
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "读取失败" });
    }
  });

  // 历史补档：对选中的过去生活日批量跑伙伴际遇链（force 宽松），不碰做册总结
  app.post("/api/partner-moods/backfill", async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) || {};
      const data = getData();
      const settings = data.getSettings();
      if (!settings.partnerMoodEnabled) return c.json({ ok: false, error: "先在设置里打开伙伴心情线" });
      if (normalizeMoodDiscoveryMode(settings.moodDiscoveryMode) === "off") {
        return c.json({ ok: false, error: "自动情绪发现关着，伙伴心情线不会跑" });
      }
      const normalized = normalizePartnerMoodDates(body.dates, normalizeBoundaryHour(settings.dayBoundaryHour));
      if (normalized.error) return c.json({ ok: false, error: normalized.error });
      return c.json(await submitPartnerMoodBackfill(normalized.dates));
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "补档任务创建失败" });
    }
  });

  // 补档任务进度（独立路径，避免与 /api/partner-moods/:date 撞车）
  app.get("/api/partner-moods-jobs", async (c) => {
    try {
      const data = getData();
      const jobs = data.listPartnerMoodJobs().slice(0, 5).map(decoratePartnerMoodJob);
      return c.json({ ok: true, jobs, active: !!findActivePartnerMoodJob(data) });
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "读取失败" });
    }
  });

  // 确认收下：跑完的补档卡退场，刷新后不再弹（有失败天数的也允许收下）
  app.post("/api/partner-moods-jobs/:id/dismiss", async (c) => {
    try {
      const data = getData();
      const job = data.getPartnerMoodJob(c.req.param("id"));
      if (!job) return c.json({ ok: false, error: "找不到这项补档任务" });
      if (job.status !== "completed" && job.status !== "completed_with_errors") {
        return c.json({ ok: false, error: "补档还没跑完，先等它一会儿" });
      }
      await data.updatePartnerMoodJob(job.id, { dismissedAt: new Date().toISOString() });
      return c.json({ ok: true, job: decoratePartnerMoodJob(data.getPartnerMoodJob(job.id)) });
    } catch (e) {
      return c.json({ ok: false, error: e?.message || "确认失败" });
    }
  });
}

export { mergeRetryOutcomes };


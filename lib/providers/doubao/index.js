/**
 * dsh-doubao-connect —— 把豆包账号（doubao.com 网页/桌面客户端的免费额度）
 * 接入 the coding assistant。
 *
 * ## 契约速查
 *
 *   · 上游没有公开 API：对话走豆包客户端/网页的 `POST https://www.doubao.com/chat/completion`，
 *     响应是三行一帧的 ByteDance SSE 变体（`id:` / `event:` / `data:`），**不是** OpenAI SSE。
 *     本模块在回环 shim 里把它翻译成 OpenAI `/v1/chat/completions`。
 *   · 凭据：`connect-auth/doubao.json`（0600），含 `cookies`（`Cookie:` 头的 sessionid 等）
 *     与 `identity`（`deviceId` / `fp` / `webId` / `clientVersion` / `chromiumVersion`）。
 *     **没有现成凭据时**提供 `scripts/doubao-login.mjs`：拉起本机 Chromium（Chrome/Edge）
 *     扫码登录 → CDP 取 cookie + 网页请求指纹（UA/Referer/sec-ch-ua/query），写同一份文件。
 *   · 设备指纹：`device_id` + `fp=verify_<device_id>` 是风控绑定的。随机生成会被
 *     `710022004` 拒绝。优先从已登录过的豆包桌面客户端（`Local State` 的
 *     `aha.device.device_id`）读取；没有桌面客户端时用登录浏览器里豆包页面自己发出的
 *     请求身份（`query.device_id` 等）—— 这一点由 `scripts/doubao-login.mjs` 完成。
 *   · 模型目录：`POST /alice/slot/action_bar_v3/brief_list`，带每个模型的
 *     `model_item_key`、上下文窗口、`reasoning_effort_config.option_list` 和 `tag_list`（倍率）。
 *     目录不存在或取不到时用内置兜底表（不阻塞启动）。
 *   · 工具调用：豆包网页接口没有原生 `tools` 字段。本模块用**提示词模拟**
 *     （`[TOOL_CALL]{...}[/TOOL_CALL]` 标记），把模型输出里的标记翻译成 OpenAI `tool_calls`
 *     交回 pi-ai，由 DSH 宿主执行并走权限系统。模型不配或格式不对时降级为普通文本。
 *   · 风控：`710022004` 是滑块验证，不是普通限流 —— 连续重试会加重标记。
 *     命中后记入冷却（`risk-memory` 语义），期间直接返回明确错误，不自动重试，
 *     等用户去豆包网页完成滑块验证或稍后恢复。
 *   · 数据流：DSH ──OpenAI──▶ 回环 shim（127.0.0.1 随机端口 + 随机 bearer）
 *     ──三行帧 SSE──▶ www.doubao.com。
 *
 * @module dsh-doubao-connect
 */

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { findBrowser } from "../../../scripts/doubao-browser.mjs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { PiAiAdapter } from "@deepseek-ai/dsh-llm-pi-ai";
import { resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { abortOnClientDisconnect, briefMessage, hostIsLoopback, loopbackRequest, originIsLoopback, withLegacyImageBudget, writeJson } from "../../shared/http.js";
import { pollInterval, readBody, writeState as writeChannelState } from "../../shared/node.js";
import { hiddenMatcher } from "../../shared/hidden.js";
import { diffCatalog } from "../../shared/catalog-diff.js";

//#region 常量

/** Cordis 插件名。必须与 cordis.patch.yml 里的 `id` 一致。 */
export const name = "llm-doubao";
/** 注册 provider 之前必须先拿到模型注册表。 */
export const inject = ["llm"];

/** DSH 里对用户展示的 provider id，也是模型选择器上那一组的名字（= 渠道名）。 */
const DOUBAO_PROVIDER = "doubao";
const DOUBAO_DISPLAY_NAME = "Doubao CN";

/** 豆包对话端点（与桌面客户端/网页同一入口）。 */
const CHAT_ENDPOINT = "https://www.doubao.com/chat/completion";
/** 模型目录 + 倍率（同一次请求都从这份文档里读）。 */
const BRIEF_ENDPOINT = "https://www.doubao.com/alice/slot/action_bar_v3/brief_list";
/** 额度（月度额度 / 活动赠送额度）。 */
const QUOTA_ENDPOINT = "https://www.doubao.com/alice/commerce/sale/subscription/quota/summary/";

/** 默认 Bot（豆包助手）。 */
const BOT_ID = "7338286299411103781";
const CHAT_AID = "582478";

/** 兜底客户端版本（客户端升级时以登录时抓到的指纹/本地缓存为准）。 */
const FALLBACK_CLIENT_VERSION = "2.35.12";
const FALLBACK_CHROMIUM_VERSION = "147.0.7727.149";
const FALLBACK_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  `Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/${FALLBACK_CLIENT_VERSION}`;

/** 风控业务码（滑块验证，不是普通限流；不要自动重试）。 */
const RISK_CODES = new Set([710022002, 710022004]);
/** 凭据失效业务码（登录失效，需要重新扫码登录）。 */
const AUTH_CODES = new Set([710012001, 710012002]);

/** 目录/额度类小型请求超时。 */
const SMALL_TIMEOUT_MS = 15000;
/** 流空闲上限：DSH 宿主用这个值判定"卡住"；与另外三家对齐。 */
const DOUBAO_STREAM_IDLE_TIMEOUT_MS = 300000;
/** 模型目录缓存 TTL：与 Trae 倍率类似，按小时级变化。 */
const CATALOG_TTL_MS = 10 * 60 * 1000;

/** 凭据文件名（落 `$DSH_HOME/connect-auth/doubao.json`）。 */
const AUTH_FILENAME = "doubao.json";
const CATALOG_FILENAME = ".doubao-catalog.json";
const STATE_FILENAME = ".doubao-connect-state.json";

//#endregion

//#region 状态与工具

/** 运行态落盘（`$DSH_HOME/.doubao-connect-state.json`），与另外三条渠道同一份实现。 */
function writeState(patch, logger) {
  writeChannelState({ filename: STATE_FILENAME, patch, logger });
}

/** 16 位数字设备号：首位固定 7，与客户端生成形态一致（仅用于兜底）。 */
function randomDigits(len, lead) {
  let out = String(lead);
  for (let i = 1; i < len; i += 1) out += String(Math.floor(Math.random() * 10));
  return out;
}

/** 数值字段的宽容读取：非有限数或负数当缺失。 */
function num(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** 把 "1,200" 这类带千分位的字符串读成数字；读不出返回 undefined（不是 0）。 */
function parseAmount(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return undefined;
  const digits = value.replace(/[,\s_]/g, "");
  if (!/^-?\d+(?:\.\d+)?$/.test(digits)) return undefined;
  const parsed = Number(digits);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** 凭据文件的路径。 */
export function doubaoAuthPath() {
  return join(resolveDshHome(), "connect-auth", AUTH_FILENAME);
}

/** 目录快照文件路径。 */
function catalogPath() {
  return join(resolveDshHome(), CATALOG_FILENAME);
}

/** 目录快照磁盘路径（供状态文档透出）。 */
export function doubaoCatalogPath() {
  return catalogPath();
}

//#endregion

//#region 模型目录与兜底表

/**
 * 内置兜底目录（2026-11 实测，仅用于首启/目录接口不可用时的占位）。
 *
 * `levels` 是豆包自己的思考档位编号（3=低 4=中 5=高 6=极高 7=最高），
 * 各模型不一样：豆包系 3/4/5，GLM 3/5/7，Qwen 3/5/6。这里的 `levels` 只是兜底，
 * 真实值来自 `brief_list` 的 `reasoning_effort_config.option_list`。
 */
export const FALLBACK_MODELS = Object.freeze([
  { id: "doubao", key: "0", name: "Doubao CN Fast", modeId: "1", agentMode: 2, convMode: 1, deepThink: 0, levels: [3, 4, 5], contextWindow: 131072 },
  { id: "doubao-expert", key: "3", name: "Doubao CN Expert", modeId: "1", agentMode: 2, convMode: 1, deepThink: 1, levels: [3, 4, 5], contextWindow: 131072 },
  { id: "doubao-auto", key: "9", name: "Doubao CN Auto", modeId: "3", agentMode: 1, convMode: 3, deepThink: 9, levels: [3, 4, 5], contextWindow: 256000 },
  { id: "doubao-2.1-lite", key: "seed-lite-7b", name: "Doubao CN 2.1 Lite", modeId: "3", agentMode: 1, convMode: 3, deepThink: 4, levels: [3, 4, 5], contextWindow: 256000 },
  { id: "doubao-2.1-pro", key: "5", name: "Doubao CN 2.1 Pro", modeId: "3", agentMode: 1, convMode: 3, deepThink: 5, levels: [3, 4, 5], contextWindow: 256000 },
  { id: "deepseek-v4.1-flash", key: "person-deepseek-v4-1-flash-261017", name: "DeepSeek V4.1 Flash", modeId: "3", agentMode: 1, convMode: 3, deepThink: 4, levels: [3, 4, 5, 6, 7], contextWindow: 300000 },
  { id: "deepseek-v4-pro", key: "person-deepseek-v4-pro-ga-260813", name: "DeepSeek V4 Pro", modeId: "3", agentMode: 1, convMode: 3, deepThink: 4, levels: [3, 4, 5, 6, 7], contextWindow: 300000 },
  { id: "kimi-k3.1-pro", key: "person-kimi-k3-1-pro-261111", name: "Kimi K3.1 Pro", modeId: "3", agentMode: 1, convMode: 3, deepThink: 4, levels: [3, 4, 5, 6, 7], contextWindow: 300000 },
  { id: "kimi-k3.1-pro-highspeed", key: "person-kimi-k3-1-pro-highspeed-261111", name: "Kimi K3.1 Pro 高速", modeId: "3", agentMode: 1, convMode: 3, deepThink: 4, levels: [3, 4, 5, 6, 7], contextWindow: 300000 },
  { id: "kimi-k3", key: "person-kimi-k3-261111", name: "Kimi K3", modeId: "3", agentMode: 1, convMode: 3, deepThink: 4, levels: [3, 4, 5, 6, 7], contextWindow: 300000 },
  { id: "glm-5.3", key: "person-glm-5-3-261111", name: "GLM 5.3", modeId: "3", agentMode: 1, convMode: 3, deepThink: 8, levels: [3, 5, 7], contextWindow: 300000 },
  { id: "glm-5.3-flash", key: "person-glm-5-3-flash-261111", name: "GLM 5.3 Flash", modeId: "3", agentMode: 1, convMode: 3, deepThink: 8, levels: [3, 5, 7], contextWindow: 300000 },
  { id: "qwen4-max", key: "person-qwen4-max", name: "Qwen 4 Max", modeId: "3", agentMode: 1, convMode: 3, deepThink: 4, levels: [3, 5, 6], contextWindow: 300000 },
  { id: "qwen3.8-max", key: "person-qwen3-8-max", name: "Qwen 3.8 Max", modeId: "3", agentMode: 1, convMode: 3, deepThink: 4, levels: [3, 5, 6], contextWindow: 300000 },
  { id: "qwen3.8-flash", key: "person-qwen3-8-flash", name: "Qwen 3.8 Flash", modeId: "3", agentMode: 1, convMode: 3, deepThink: 4, levels: [3, 5, 6], contextWindow: 300000 },
].map((entry) => Object.freeze(entry)));

/** 档位编号 → pi-ai 的档位 id。`off` 单独处理（始终不提供或映射到最弱档）。 */
export const LEVEL_EFFORT_ID = Object.freeze({ 3: "low", 4: "medium", 5: "high", 6: "xhigh", 7: "max" });
/** pi-ai 档位 id → 豆包编号。 */
export const EFFORT_ID_LEVEL = Object.freeze(
  Object.fromEntries(Object.entries(LEVEL_EFFORT_ID).map(([level, id]) => [id, Number(level)])),
);
/** 豆包对档位的展示名。 */
const LEVEL_NAME = Object.freeze({ 3: "低", 4: "中", 5: "高", 6: "极高", 7: "最高" });

/**
 * 稳定 id：同一个 `model_item_key` 始终映射到同一个 DSH 模型 id。
 *
 * 内置表里的 key 沿用既定 id（用户会话/配置里存的是这些）；新发现的模型从 key
 * 派生一个 slug，不依赖硬编码。
 */
const ID_BY_KEY = Object.freeze(Object.fromEntries(FALLBACK_MODELS.map((entry) => [entry.key, entry.id])));

function idForKey(key) {
  const known = ID_BY_KEY[key];
  if (known !== undefined) return known;
  return String(key)
    .replace(/^person-/, "")
    .replace(/-\d{6}$/, "")
    .replace(/_/g, "-");
}

/** 从一个 brief_list 响应里找 `model_list.item_list`。 */
function findModelRows(payload) {
  let found;
  const visit = (node) => {
    if (found !== undefined || node === null || typeof node !== "object") return;
    if (Array.isArray(node.model_list?.item_list) && node.model_list.item_list.length > 0) {
      found = node.model_list.item_list;
      return;
    }
    for (const value of Object.values(node)) visit(value);
  };
  visit(payload);
  return found;
}

/** 从 brief_list 的 `menu_conf.item_list` 里取 `item_id → agent_mode`。 */
function agentModesOf(payload) {
  const modes = {};
  let list;
  const visit = (node) => {
    if (list !== undefined || node === null || typeof node !== "object") return;
    if (Array.isArray(node.menu_conf?.item_list) && node.menu_conf.item_list.some(row => row?.agent_mode != null)) {
      list = node.menu_conf.item_list;
      return;
    }
    for (const value of Object.values(node)) visit(value);
  };
  visit(payload);
  for (const entry of list ?? []) {
    const id = String(entry?.item_id ?? "");
    const mode = Number(entry?.agent_mode);
    if (id !== "" && Number.isFinite(mode) && modes[id] === undefined) modes[id] = mode;
  }
  return modes;
}

/** 每个模型的思考档位：来自 `reasoning_effort_config.option_list`，缺省用 3/4/5。 */
function levelsOf(item) {
  const options = Array.isArray(item?.reasoning_effort_config?.option_list) ? item.reasoning_effort_config.option_list : [];
  const levels = options
    .map((option) => Number(option?.level))
    .filter((level) => Number.isFinite(level) && LEVEL_EFFORT_ID[level] !== undefined);
  const unique = [...new Set(levels)].sort((a, b) => a - b);
  return unique.length > 0 ? unique : [3, 4, 5];
}

function defaultLevelOf(item, levels) {
  const value = Number(item?.reasoning_effort_config?.default_level);
  return levels.includes(value) ? value : levels[0];
}

/** 从 tag_list 里解析展示用的倍率（如 "0.65x" → "x0.65"；"小额免费" 原样）。 */
function rateFromTags(tags) {
  const parts = [];
  for (const tag of Array.isArray(tags) ? tags : []) {
    const text = typeof tag === "string" ? tag : tag?.text;
    if (typeof text !== "string" || text.trim() === "") continue;
    const trimmed = text.trim();
    const match = /(\d+(?:\.\d+)?)\s*x\b/i.exec(trimmed);
    if (match === null) {
      parts.push(trimmed);
      continue;
    }
    const words = trimmed.replace(match[0], "").replace(/\s+/g, " ").trim();
    parts.push(`x${match[1]}${words ? ` ${words}` : ""}`);
  }
  return parts.length === 0 ? undefined : parts.join(" · ");
}

/**
 * 把 brief_list 的响应转成目录条目。
 *
 * 没有模型行时返回 undefined（调用方保留上一次的目录），而不是用空目录覆盖 ——
 * 接口偶尔会回一个壳文档，空目录会让模型选择器整组消失。
 */
function modelDisplayName(name) {
  if (["快速", "专家", "自动"].includes(name)) name = "Doubao CN " + name;
  return name.replace(/^豆包\s*/, "Doubao CN ").trim()
    .replace(/^Doubao CN 快速$/, "Doubao CN Fast")
    .replace(/^Doubao CN 专家$/, "Doubao CN Expert")
    .replace(/^Doubao CN 自动$/, "Doubao CN Auto");
}

export function catalogFromBrief(payload) {
  const rows = findModelRows(payload);
  if (rows === undefined) return undefined;
  const agentModes = agentModesOf(payload);
  const entries = [];
  const seen = new Set();
  for (const item of rows) {
    const rawKey = item?.model_item_key;
    if (typeof rawKey !== "string" && typeof rawKey !== "number") continue;
    const key = String(rawKey);
    if (seen.has(key)) continue;
    seen.add(key);
    const levels = levelsOf(item);
    const itemId = String(item?.item_id ?? "");
    const modeId = String(item?.default_mode ?? (itemId === "0" || itemId === "3" ? "1" : "3"));
    const agentMode = Number.isFinite(agentModes[itemId]) ? agentModes[itemId] : modeId === "1" ? 2 : 1;
    const extraParams = item?.model_extra_params !== null && typeof item?.model_extra_params === "object" && !Array.isArray(item.model_extra_params)
      ? { ...item.model_extra_params }
      : undefined;
    const windowRaw = Number(extraParams?.total_window_size);
    const base = FALLBACK_MODELS.find((entry) => entry.key === key);
    entries.push(Object.freeze({
      id: idForKey(key),
      key,
      name: typeof item?.name === "string" && item.name.trim() !== "" ? modelDisplayName(item.name.trim()) : idForKey(key),
      modeId,
      agentMode,
      convMode: modeId === "1" ? 1 : 3,
      effort: defaultLevelOf(item, levels),
      deepThink: base?.deepThink ?? (modeId === "1" ? 1 : 4),
      levels,
      extraParams,
      contextWindow: Number.isFinite(windowRaw) && windowRaw > 0 ? Math.floor(windowRaw) : base?.contextWindow ?? 131072,
      rate: rateFromTags(item?.tag_list),
      needLogin: item?.need_login === true,
    }));
  }
  return entries.length > 0 ? entries : undefined;
}

/**
 * 目录存储：内存 + `$DSH_HOME/.doubao-catalog.json` 缓存。
 *
 * 读不到/损坏/为空都回落到内置兜底表，绝不返回空目录（空目录会让模型组从
 * 选择器里消失）。`lastError` / `source` 给状态文档透出，排查时一眼看出
 * "目录现在是 live、缓存还是兜底"。
 */
function isSubscriptionOnly(id) {
  return id === "doubao-2.1-pro" || id === "5";
}

function availableModel(entry) {
  return !isSubscriptionOnly(entry.id) && !isSubscriptionOnly(entry.key);
}

export function createCatalog(options = {}) {
  const logger = options.logger;
  const file = options.file ?? catalogPath();
  let entries = FALLBACK_MODELS.filter(availableModel);
  let source = "fallback";
  let retryAfter = 0;
  let fetchedAt = 0;
  let lastError;

  // 启动时先读磁盘缓存（比兜底表新）。
  try {
    if (existsSync(file)) {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      const list = Array.isArray(saved?.entries) ? saved.entries : [];
      const valid = list.filter((entry) => typeof entry?.id === "string" && typeof entry?.key === "string" && availableModel(entry));
      if (valid.length > 0) {
        entries = valid.map(entry => ({ ...entry, name: modelDisplayName(entry.name || entry.id) }));
        source = "cache";
        fetchedAt = typeof saved.fetchedAt === "number" ? saved.fetchedAt : 0;
      }
    }
  } catch (error) {
    logger?.warn?.(`dsh-doubao-connect: 读取目录缓存失败（沿用兜底目录）— ${briefMessage(error)}`);
  }

  /** 目录里按 id 找模型；找不到返回 undefined（由调用方决定兜底）。 */
  function find(id) {
    return entries.find((entry) => entry.id === id);
  }

  /** 按 `model_item_key` 找（历史会话/别名兼容）。 */
  function findByKey(key) {
    return entries.find((entry) => entry.key === key);
  }

  /** 用一份新的 brief_list 响应刷新目录并落盘。 */
  function applyBrief(payload) {
    const next = catalogFromBrief(payload)?.filter(availableModel);
    if (next === undefined) {
      markFailed(new Error("brief_list 没有返回可用的模型行"));
      logger?.warn?.("dsh-doubao-connect: 目录接口没有返回模型行，保留上一次目录");
      return undefined;
    }
    retryAfter = 0;
    entries = next;
    source = "live";
    fetchedAt = Date.now();
    lastError = undefined;
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify({ version: 1, fetchedAt, entries }, null, 2)}\n`, { mode: 0o600 });
    } catch (error) {
      logger?.warn?.(`dsh-doubao-connect: 目录缓存写入失败 — ${briefMessage(error)}`);
    }
    return next;
  }

  function markFailed(error) {
    retryAfter = Date.now() + 15 * 60_000;
    lastError = error;
  }

  return {
    current: () => entries,
    find,
    findByKey,
    applyBrief,
    markFailed,
    source: () => source,
    fetchedAt: () => fetchedAt,
    lastError: () => (lastError === undefined ? undefined : briefMessage(lastError)),
    isStale: () => Date.now() >= retryAfter && Date.now() - fetchedAt > CATALOG_TTL_MS,
  };
}

//#endregion

//#region 凭据（connect-auth/doubao.json）

/**
 * 凭据文档形状（由 `scripts/doubao-login.mjs` 写出，也可在面板/手工粘贴）：
 *
 * ```json
 * {
 *   "cookies": "sessionid=...; sessionid_ss=...; ...",
 *   "identity": {
 *     "deviceId": "7...", "fp": "verify_7...", "webId": "...",
 *     "clientVersion": "2.35.12", "chromiumVersion": "147.0.7727.149",
 *     "userAgent": "Mozilla/5.0 ...", "referer": "https://www.doubao.com/chat/",
 *     "secChUa": "\"Chromium\";v=\"147\", ...", "query": { ... }
 *   },
 *   "account": { "name": "..." },
 *   "savedAt": "2026-..."
 * }
 * ```
 *
 * `identity` 里与网页指纹相关的字段可选：缺省时用客户端默认值 + 从 `deviceId` 拼出的
 * `fp=verify_<deviceId>`。`deviceId` 必须有（风控按它绑定账号，随机生成会被拒）。
 */
export function createCredentialStore(options = {}) {
  const file = options.file ?? doubaoAuthPath();
  const logger = options.logger;

  function read() {
    if (!existsSync(file)) return undefined;
    let raw;
    try {
      raw = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    } catch (error) {
      logger?.warn?.(`dsh-doubao-connect: 凭据文件无法解析 — ${briefMessage(error)}`);
      return undefined;
    }
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const cookies = normalizeCookies(raw.cookies ?? raw.cookie);
    if (cookies === "") return undefined;
    const identity = normalizeIdentity(raw.identity);
    if (identity === undefined) return undefined;
    return {
      cookies,
      identity,
      account: normalizeAccount(raw.account),
      savedAt: typeof raw.savedAt === "string" ? raw.savedAt : undefined,
      source: file,
    };
  }

  function write(credential) {
    const normalized = normalizeCredential(credential);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 });
    return normalized;
  }

  return {
    path: () => file,
    read,
    write,
    exists: () => existsSync(file),
    remove: () => {
      try {
        if (existsSync(file)) unlinkSync(file);
      } catch { /* ignore */ }
    },
  };
}

/** Cookie 既接受 "a=b; c=d" 字符串，也接受对象（name → value）。 */
function normalizeCookies(value) {
  if (typeof value === "string") return value.trim();
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return Object.entries(value)
      .filter(([name, val]) => typeof name === "string" && name !== "" && typeof val === "string" && val !== "")
      .map(([name, val]) => `${name}=${val}`)
      .join("; ");
  }
  return "";
}

function splitCookies(header) {
  const map = new Map();
  for (const part of String(header ?? "").split(";")) {
    const item = part.trim();
    const eq = item.indexOf("=");
    if (eq <= 0) continue;
    const name = item.slice(0, eq).trim();
    const value = item.slice(eq + 1).trim();
    if (name !== "" && value !== "") map.set(name, value);
  }
  return map;
}

const REQUIRED_COOKIE_NAMES = ["sessionid", "sessionid_ss", "sid_tt", "uid_tt"];

/** 凭据是否包含核心会话 cookie。 */
export function cookiesUsable(header) {
  const map = splitCookies(header);
  return REQUIRED_COOKIE_NAMES.every((name) => map.has(name)) && map.has("sessionid");
}

function normalizeIdentity(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const rawId = typeof value.deviceId === "string" ? value.deviceId.trim() : "";
  const deviceId = rawId !== "" ? rawId : typeof value.device_id === "string" ? value.device_id.trim() : "";
  if (deviceId === "") return undefined;
  const webId = typeof value.webId === "string" && value.webId.trim() !== ""
    ? value.webId.trim()
    : typeof value.web_id === "string" && value.web_id.trim() !== ""
      ? value.web_id.trim()
      : deviceId;
  const fp = typeof value.fp === "string" && value.fp.trim() !== "" ? value.fp.trim() : `verify_${deviceId}`;
  const query = value.query !== null && typeof value.query === "object" && !Array.isArray(value.query) ? { ...value.query } : undefined;
  return {
    deviceId,
    fp,
    webId,
    clientVersion: validVersion(value.clientVersion) ?? FALLBACK_CLIENT_VERSION,
    chromiumVersion: validVersion(value.chromiumVersion) ?? FALLBACK_CHROMIUM_VERSION,
    ...typeof value.userAgent === "string" && value.userAgent !== "" ? { userAgent: value.userAgent } : {},
    ...typeof value.referer === "string" && value.referer !== "" ? { referer: value.referer } : {},
    ...typeof value.secChUa === "string" && value.secChUa !== "" ? { secChUa: value.secChUa } : {},
    ...query !== undefined && Object.keys(query).length > 0 ? { query } : {},
  };
}

/** 版本号形状校验：只允许数字与点（避免把任意字符串拼进 header/query）。 */
function validVersion(value) {
  return typeof value === "string" && /^\d{1,6}(?:\.\d{1,6}){1,3}(?:-[0-9A-Za-z.]+)?$/.test(value.trim())
    ? value.trim()
    : undefined;
}

function normalizeAccount(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const name = typeof value.name === "string" ? value.name.trim() : "";
  return name === "" ? undefined : { name };
}

function normalizeCredential(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("凭据必须是 JSON 对象");
  const cookies = normalizeCookies(raw.cookies ?? raw.cookie);
  if (cookies === "") throw new Error("凭据缺少 cookies");
  const identity = normalizeIdentity(raw.identity);
  if (identity === undefined) throw new Error("凭据缺少 identity.deviceId");
  const account = normalizeAccount(raw.account);
  return {
    cookies,
    identity,
    ...account === undefined ? {} : { account },
    savedAt: new Date().toISOString(),
  };
}

//#endregion

//#region 上游客户端（豆包方言）

/** 从凭据里读 msToken（Cookie 里可能带，也可能是 query 的一部分）。 */
function msTokenOf(credential) {
  const map = splitCookies(credential.cookies);
  const fromCookie = map.get("msToken");
  if (typeof fromCookie === "string" && fromCookie !== "") return fromCookie;
  const fromQuery = credential.identity.query?.msToken;
  return typeof fromQuery === "string" && fromQuery !== "" ? fromQuery : undefined;
}

/**
 * 出站请求的 query 串。
 *
 * 登录时抓到的 `identity.query`（来自官方页面自己发出的请求）**优先且整体使用** ——
 * 它保证 aid/device_id/fp/version 等字段来自同一个网页身份；没有抓到时才用默认拼装。
 * `web_tab_id` 每次请求现生成，`msToken` 来自 Cookie/query 但绝不落盘重放。
 */
export function buildQuery(identity, options = {}) {
  const msToken = options.msToken;
  if (identity.query !== undefined && Object.keys(identity.query).length > 0) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(identity.query)) {
      if (key === "msToken" || key === "web_tab_id" || key === "a_bogus" || key === "x-bogus") continue;
      if (typeof value === "string" && value !== "") params.set(key, value);
    }
    if (msToken !== undefined) params.set("msToken", msToken);
    params.set("web_tab_id", randomUUID());
    return params.toString();
  }
  const params = new URLSearchParams({
    aid: CHAT_AID,
    channel: "win",
    client_platform: "pc_client",
    device_platform: "web",
    doubao_device_platform: "web",
    pc_version: identity.clientVersion,
    runtime: "web",
    runtime_version: "3.41.0",
    web_platform: "web",
    language: "zh",
    pkg_type: "release_version",
    real_aid: CHAT_AID,
    region: "CN",
    sys_region: "CN",
    samantha_web: "1",
    "use-olympus-account": "1",
    version_code: "20800",
    device_id: identity.deviceId,
    fp: identity.fp,
    web_id: identity.webId,
    web_tab_id: randomUUID(),
    tz_name: "Asia/Shanghai",
    chromium_version: identity.chromiumVersion,
    tea_uuid: identity.deviceId,
  });
  if (msToken !== undefined) params.set("msToken", msToken);
  return params.toString();
}

/** 出站请求头。UA/Referer/sec-ch-ua 缺失时用客户端默认（抓包到的客户端形态）。 */
export function buildHeaders(credential) {
  const identity = credential.identity;
  return {
    "User-Agent": identity.userAgent ?? FALLBACK_UA,
    Referer: identity.referer ?? "chrome://doubao-chat/",
    Accept: "*/*",
    "Accept-Language": "zh-CN,zh;q=0.9",
    "sec-ch-ua": identity.secChUa ?? '"Chromium";v="147", "Not.A/Brand";v="8"',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Windows"',
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "cors",
    "sec-fetch-site": "same-origin",
    "agw-js-conv": "str",
    "x-flow-trace": `${randomUUID().replace(/-/g, "")}-${randomUUID().replace(/-/g, "")}-01`,
    "last-event-id": "undefined",
    Cookie: credential.cookies,
  };
}

/**
 * 构造豆包对话请求体。
 *
 * 关键约定（来自官方客户端抓包，开源实现一致）：
 *   · `model_item_key` / `reasoning_effort` / `mode_id` / `agent_mode` /
 *     `conversation_mode` 这组五元组出现在 `conversation_init_ext`、`model_config`、
 *     `aggregate_params` 三处；只写一处会被服务端忽略、静默用默认模型。
 *   · `need_deep_think` 对普通对话是 0/1 一类的开关，对「工作任务」模型是固定值（如 9/10001）；
 *     不传对应值会退化成普通对话。
 *   · 请求只有一个文本块（豆包网页接口不接受 OpenAI 的 messages 数组，历史由客户端摊平成 prompt）。
 */
export function buildChatBody(text, entry, options = {}) {
  const level = Number.isFinite(Number(options.effortLevel)) ? Number(options.effortLevel) : entry.effort;
  const effort = String(level);
  const deepThink = entry.modeId === "1" && options.think !== undefined ? (options.think ? 1 : 0) : entry.deepThink;
  const conversationId = typeof options.conversationId === "string" ? options.conversationId : "";
  return {
    client_meta: {
      local_conversation_id: conversationId !== "" ? conversationId : `local_${randomDigits(16, "1")}`,
      conversation_id: conversationId,
      bot_id: BOT_ID,
      last_section_id: "",
      last_message_index: null,
    },
    messages: [
      {
        local_message_id: randomUUID(),
        content_block: [
          {
            block_type: 10000,
            content: {
              text_block: { text, icon_url: "", icon_url_dark: "", summary: "" },
              pc_event_block: "",
            },
            block_id: randomUUID(),
            parent_id: "",
            meta_info: [],
            extra_info: {},
            append_fields: [],
          },
        ],
        message_status: 0,
      },
    ],
    option: {
      agent_mode: entry.agentMode,
      need_deep_think: deepThink,
      scene_type: 0,
      need_create_conversation: conversationId === "",
      conversation_init_option: { need_ack_conversation: true },
      conversation_init_ext: { model_item_key: entry.key, reasoning_effort: effort, mode_id: entry.modeId },
      sse_recv_event_options: { support_chunk_delta: true },
      support_lazy_fetch_stream: true,
      is_old_user: true,
      recovery_option: {
        is_recovery: false,
        req_create_time_sec: Math.floor(Date.now() / 1000),
        append_sse_event_scene: 0,
      },
      model_config: { model_item_key: entry.key, model_extra_params: entry.extraParams ?? {}, reasoning_effort: level },
      aggregate_params: {
        mention_skill_list: "[]",
        mention_plugin_list: "[]",
        mention_ext: "[{}]",
        conversation_mode: String(entry.convMode),
        mode_id: entry.modeId,
        model_item_key: entry.key,
        agent_mode: String(entry.agentMode),
        reasoning_effort: effort,
        provider_id: "",
      },
      conversation_mode: entry.convMode,
      unique_key: randomUUID(),
    },
    user_context: [],
    ext: {
      agent_mode: String(entry.agentMode),
      use_deep_think: String(deepThink),
      sub_conv_firstmet_type: "1",
      collection_id: "",
      is_finish: "1",
      conversation_init_option: '{"need_ack_conversation":true}',
      commerce_credit_config_enable: "0",
    },
  };
}

/**
 * 一帧结束的标志：空行。**同时认 LF LF 与 CRLF CRLF**（豆包发的是后者）。
 *
 * 不带 `g`：每次 `exec` 都从 0 开始，不会被 lastIndex 串味。
 */
const FRAME_SEPARATOR = /\r?\n\r?\n/;

/**
 * 解析一帧三行 SSE（`id:` / `event:` / `data:` 直到空行）。
 *
 * 豆包的 SSE 不是标准 `data:`-only：`event:` 行带事件类型，`data:` 可能跨多行。
 * 这里返回 `{ event, data }`（data 是拼接后的字符串，调用方自己 JSON.parse）。
 */
export function* parseFrames(chunk) {
  let event = "";
  const data = [];
  for (const raw of String(chunk).split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line === "") {
      if (data.length > 0) {
        yield { event, data: data.join("\n") };
        event = "";
        data.length = 0;
      }
      continue;
    }
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).trim());
    // `id:` / 注释行忽略
  }
  if (data.length > 0) yield { event, data: data.join("\n") };
}

function tryJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * 豆包文本块的归属跟踪器（一次流一个实例）。
 *
 * 豆包把"思考正文"和"回答正文"都推成 `block_type=10000` 文本块：
 *   · `block_type=10040` 是思考块的**头**（只有标题、没有正文），记住它的 `block_id`；
 *   · 后面 `parent_id` 指向它的 10000 文本块就是思考正文（reasoning）；
 *   · 其余 10000 文本块是回答正文。
 * `CHUNK_DELTA` 事件只带 `text` 不带块身份，归到"最近声明的块"。
 */
export function createTextTracker() {
  const thinkingBlocks = new Set();
  let kind = "answer";
  return {
    get kind() {
      return kind;
    },
    absorb(event, payload) {
      if (payload === null || typeof payload !== "object") return [];
      const blocks = [];
      if (event === "STREAM_MSG_NOTIFY" || event === "FULL_MSG_NOTIFY") {
        const content = payload?.message?.content ?? payload?.content;
        if (Array.isArray(content?.content_block)) blocks.push(...content.content_block);
      } else if (event === "STREAM_CHUNK") {
        for (const op of Array.isArray(payload?.patch_op) ? payload.patch_op : []) {
          if (op?.patch_object === 111) continue; // 语音镜像
          if (Array.isArray(op?.patch_value?.content_block)) blocks.push(...op.patch_value.content_block);
        }
      }
      const out = [];
      for (const block of blocks) {
        const type = Number(block?.block_type);
        if (type === 10040) {
          if (block?.block_id !== undefined && block?.block_id !== null && block.block_id !== "") {
            thinkingBlocks.add(String(block.block_id));
          }
          kind = "reasoning";
          continue;
        }
        if (type !== 10000) continue;
        const parent = block?.parent_id;
        const isThinkingChild =
          parent !== undefined && parent !== null && parent !== "" && parent !== 0 && thinkingBlocks.has(String(parent));
        kind = isThinkingChild ? "reasoning" : "answer";
        const text = block?.content?.text_block?.text;
        if (typeof text === "string" && text !== "") out.push({ kind, text });
      }
      if (event === "CHUNK_DELTA" && typeof payload?.text === "string" && payload.text !== "") {
        out.push({ kind, text: payload.text });
      }
      return out;
    },
  };
}

/**
 * 上游流事件解析：把字节块 → `{ type: 'delta'|'reasoning'|'meta'|'end'|'error', ... }`。
 */
async function* readDoubaoEvents(chunks) {
  const decoder = new TextDecoder();
  let buffer = "";
  const tracker = createTextTracker();

  function* drain(block) {
    for (const frame of parseFrames(block)) {
      const payload = tryJson(frame.data);
      if (frame.event === "SSE_ACK") {
        const meta = payload?.ack_client_meta ?? {};
        if (typeof meta.conversation_id === "string" && meta.conversation_id !== "") {
          yield { type: "meta", conversationId: meta.conversation_id };
        }
        continue;
      }
      if (frame.event === "STREAM_ERROR" || frame.event === "SSE_ERROR") {
        const code = Number(payload?.error_code ?? payload?.code ?? 0) || 0;
        yield {
          type: "error",
          code,
          message: typeof payload?.error_msg === "string"
            ? payload.error_msg
            : typeof payload?.message === "string"
              ? payload.message
              : "stream error",
        };
        continue;
      }
      if (frame.event === "FULL_MSG_NOTIFY") {
        const meta = payload?.message?.conversation_id ?? payload?.conversation_id;
        if (typeof meta === "string" && meta !== "") yield { type: "meta", conversationId: meta };
        continue;
      }
      if (frame.event === "SSE_REPLY_END") {
        yield { type: "end", endType: payload?.end_type, brief: payload?.msg_finish_attr?.brief };
        continue;
      }
      for (const segment of tracker.absorb(frame.event, payload)) {
        yield { type: segment.kind === "reasoning" ? "reasoning" : "delta", text: segment.text };
      }
    }
  }

  for await (const chunk of chunks) {
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    /**
     * 逐帧切：找到一个分隔符就立刻 drain 那一帧，再从剩余部分继续找。
     *
     * 分隔符必须是 `/\r?\n\r?\n/` —— 豆包发的是 **CRLF CRLF**。只找 `"\n\n"` 的
     * 写法在 CRLF 流里永远匹配不到（两个换行之间夹着 `\r`），整条流会被当成
     * "还没收完"一直缓冲到结束才一次性 drain：表现为「等全部生成完才一次性出字」，
     * 尾帧还可能整帧丢掉。
     *
     * 正则**不带 `g` 标志**：`exec` 每次都从 0 开始，不会因为 lastIndex 串味。
     */
    let match = FRAME_SEPARATOR.exec(buffer);
    while (match !== null) {
      const end = match.index + match[0].length;
      yield* drain(buffer.slice(0, end));
      buffer = buffer.slice(end);
      match = FRAME_SEPARATOR.exec(buffer);
    }
  }
  // 尾帧可能没有分隔符（上游断流/截断），照样冲出来 —— 丢掉的可能是结束帧。
  if (buffer.trim() !== "") yield* drain(buffer);
}

/** 把常见 HTTP/业务失败码映射成可读错误（不泄露凭据）。 */
function describeDoubaoFailure(status, code, message) {
  const text = String(message ?? "").slice(0, 300);
  if (code !== undefined && RISK_CODES.has(code)) {
    return `Doubao CN触发风控（${code}，滑块验证）。请先到 www.doubao.com 完成人机验证，或稍后再试；插件不会自动重试以免加重风控。`;
  }
  if (code !== undefined && AUTH_CODES.has(code)) {
    return `Doubao CN登录已失效（${code}）。请重新扫码登录：node scripts/doubao-login.mjs`;
  }
  if (/\b710022004\b|\b710022002\b/.test(text)) {
    return `Doubao CN触发风控（滑块验证）。请先到 www.doubao.com 完成人机验证或稍后再试：${text}`;
  }
  if (/\b710012001\b|\b710012002\b|会话过期|login invalid/i.test(text)) {
    return `Doubao CN登录已失效。请重新扫码登录：node scripts/doubao-login.mjs（${text}）`;
  }
  if (status === 0) return `Doubao CN上游连接失败：${text || "网络错误"}`;
  return `Doubao CN上游返回 HTTP ${status}：${text || "无响应正文"}`;
}

/**
 * 豆包上游客户端。
 *
 * 只做三件事：对话流（chatStream）、拉目录/倍率（fetchBrief）、读额度（fetchQuota）。
 * 所有网络失败都归一成 `{ ok:false, kind, status, message }` 或抛带可读文案的错误，
 * 不把原始 cookie / token 带进错误里。
 */
// 登录页预加载的 actionBarBriefList 与 POST 共用目录结构。只解析对应的 JSON 对象。
export function briefFromChatPage(html) {
  const marker = /"actionBarBriefList"\s*:\s*(?=\{)/.exec(html);
  if (!marker) return undefined;
  const start = marker.index + marker[0].length;
  let depth = 0, quoted = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (quoted && ch === "\\") { i++; continue; }
    if (ch === '"') quoted = !quoted;
    if (quoted) continue;
    if (ch === "{") depth++;
    if (ch === "}" && --depth === 0) {
      return tryJson(html.slice(start, i + 1))?.rawResponse;
    }
  }
  return undefined;
}

export function createDoubaoClient(options = {}) {
  const logger = options.logger;
  /** 可注入 fetch，测试用；生产走全局 fetch。 */
  const fetchImpl = options.fetch ?? ((...args) => fetch(...args));

  async function postJson(credential, url, body, options2 = {}) {
    const timeout = options2.timeoutMs ?? SMALL_TIMEOUT_MS;
    const signal = options2.signal === undefined
      ? AbortSignal.timeout(timeout)
      : AbortSignal.any([options2.signal, AbortSignal.timeout(timeout)]);
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        ...buildHeaders(credential),
        "Content-Type": "application/json",
        ...options2.extraHeaders,
      },
      body: JSON.stringify(body ?? {}),
      signal,
    });
    const text = await response.text().catch(() => "");
    const parsed = tryJson(text);
    return { status: response.status, ok: response.ok, text, json: parsed };
  }

  /** 拉 brief_list（目录 + 倍率共用这一份文档）。 */
  async function fetchBrief(credential, signal) {
    const msToken = msTokenOf(credential);
    const query = buildQuery(credential.identity, { msToken });
    const result = await postJson(
      credential,
      `${BRIEF_ENDPOINT}?${query}`,
      { bot_id: BOT_ID, language_code: "zh" },
      { signal, timeoutMs: SMALL_TIMEOUT_MS },
    );
    if (!result.ok) {
      const code = num(result.json?.code) ?? num(result.json?.error?.code);
      throw new Error(describeDoubaoFailure(result.status, code, result.json?.msg ?? result.json?.message ?? result.text));
    }
    const code = num(result.json?.code);
    if (code !== undefined && code !== 0 && code !== 10000) {
      throw new Error(describeDoubaoFailure(result.status, code, result.json?.msg ?? result.json?.message));
    }
    if (catalogFromBrief(result.json)) return result.json;
    // 有些网页会话只返回功能入口。请求同源页面，不跟随跳转，不保存 HTML。
    const page = await fetchImpl("https://www.doubao.com/chat/", {
      headers: { Cookie: credential.cookies, "User-Agent": credential.identity.userAgent ?? FALLBACK_UA, Accept: "text/html" },
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(SMALL_TIMEOUT_MS)]) : AbortSignal.timeout(SMALL_TIMEOUT_MS),
    });
    if (!page.ok) throw new Error(`Doubao CN 模型目录页面 HTTP ${page.status}`);
    const brief = briefFromChatPage(await page.text());
    if (!catalogFromBrief(brief)) throw new Error("Doubao CN 接口及聊天页面均未返回模型列表，保留原目录");
    return brief;
  }

  /**
   * 拉额度（`/alice/commerce/sale/subscription/quota/summary/`）。
   *
   * 响应里每个分组带 `total_amount` / `used_amount`（千分位字符串），剩余要自己减。
   * 失败抛错，由调用方降级成状态文档里的 `quotaError`。
   */
  async function fetchQuota(credential, signal) {
    const msToken = msTokenOf(credential);
    const query = buildQuery(credential.identity, { msToken });
    const result = await postJson(
      credential,
      `${QUOTA_ENDPOINT}?${query}`,
      {},
      { signal, timeoutMs: SMALL_TIMEOUT_MS },
    );
    if (!result.ok) {
      const code = num(result.json?.code) ?? num(result.json?.error?.code);
      throw new Error(describeDoubaoFailure(result.status, code, result.json?.msg ?? result.json?.message ?? result.text));
    }
    return parseQuotaSummary(result.json);
  }

  /**
   * 发起一次对话（非流式结果之前先返回 `{ ok, response, error }`）。
   *
   * 与 Qoder/Trae 的 client 同构：成功时返回原始 `Response`（SSE 流），由 shim 先读首事件
   * 再决定翻译；失败时把风控/登录失效等归一成 `kind`（`risk` / `auth` / `upstream`）。
   */
  async function chatStream(credential, entry, text, options2 = {}) {
    const msToken = msTokenOf(credential);
    const query = buildQuery(credential.identity, { msToken });
    const body = buildChatBody(text, entry, options2);
    let response;
    try {
      response = await fetchImpl(`${CHAT_ENDPOINT}?${query}`, {
        method: "POST",
        headers: {
          ...buildHeaders(credential),
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: JSON.stringify(body),
        ...options2.signal === undefined ? {} : { signal: options2.signal },
      });
    } catch (error) {
      if (options2.signal?.aborted === true) {
        return { ok: false, kind: "aborted", status: 0, message: "已取消" };
      }
      return { ok: false, kind: "network", status: 0, message: `transport error: ${briefMessage(error)}` };
    }
    if (response.ok) {
      // 业务错误有时也包在 HTTP 200 的 JSON 里（豆包风控/登录失效会这样回）
      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().includes("text/event-stream") && !contentType.toLowerCase().includes("stream")) {
        const probe = await response.clone().text().catch(() => "");
        const json = tryJson(probe);
        const code = num(json?.code) ?? num(json?.error?.code);
        if (code !== undefined && (RISK_CODES.has(code) || AUTH_CODES.has(code))) {
          const kind = RISK_CODES.has(code) ? "risk" : "auth";
          return {
            ok: false,
            kind,
            status: 200,
            code,
            message: describeDoubaoFailure(200, code, json?.msg ?? json?.message ?? probe),
          };
        }
      }
      return { ok: true, response, msToken };
    }
    const raw = (await response.text().catch(() => "")).slice(0, 4096);
    const code = /"code"\s*:\s*(\d+)/.exec(raw)?.[1] ?? /"error_code"\s*:\s*(\d+)/.exec(raw)?.[1];
    const numericCode = code === undefined ? undefined : Number(code);
    const kind = numericCode !== undefined && RISK_CODES.has(numericCode) || /710022004|710022002/.test(raw)
      ? "risk"
      : numericCode !== undefined && AUTH_CODES.has(numericCode) || /710012001|710012002/.test(raw)
        ? "auth"
        : "upstream";
    return {
      ok: false,
      kind,
      status: response.status,
      code: numericCode,
      message: describeDoubaoFailure(response.status, numericCode, raw),
    };
  }

  async function fetchDaily(credential) {
    const query = buildQuery(credential.identity, { msToken: msTokenOf(credential) });
    const r = await postJson(credential, "https://www.doubao.com/alice/ug/campaign/v3/detail/?" + query,
      { campaign_group_code: "pc_incentive_task_mvp_v3" }, { timeoutMs: 4500 });
    if (AUTH_CODES.has(Number(r.json?.code)) || r.status === 401) return { state: "signed-out" };
    if (!r.ok || Number(r.json?.code ?? 0) !== 0) throw new Error("签到查询失败（" + (r.json?.code ?? r.status) + "）");
    return dailyStatus(r.json);
  }
  return { fetchBrief, fetchQuota, fetchDaily, chatStream };
}

/** 把 quota/summary 响应解析成统一额度形状（读不出返回 undefined，不伪造 0）。 */
export function parseQuotaSummary(payload) {
  const data = payload?.data;
  if (data === null || typeof data !== "object") return undefined;
  const groups = [];
  for (const section of [data.incentive_quota_section, data.window_limit_section]) {
    for (const group of Array.isArray(section?.window_limit_groups) ? section.window_limit_groups : []) {
      for (const limit of Array.isArray(group?.window_limits) ? group.window_limits : []) {
        const total = parseAmount(limit?.total_amount);
        const used = parseAmount(limit?.used_amount);
        if (total === undefined && used === undefined) continue;
        const limitAmount = total ?? 0;
        const usedAmount = used ?? 0;
        const label = typeof group?.feature_group_name === "string" && group.feature_group_name.trim() !== ""
          ? group.feature_group_name.trim()
          : group?.feature_group === "monthly_quota"
            ? "月度额度"
            : group?.feature_group === "doubao_activity_reward_quota"
              ? "活动赠送额度"
              : String(group?.feature_group ?? "额度");
        groups.push({
          key: String(group?.feature_group ?? ""),
          label,
          total: limitAmount,
          used: usedAmount,
          remaining: Math.max(0, limitAmount - usedAmount),
          percent: typeof limit?.used_percent === "number" ? limit.used_percent : undefined,
          endTime: typeof limit?.end_time === "number" ? limit.end_time : undefined,
        });
      }
    }
  }
  if (groups.length === 0) return undefined;
  const remaining = groups.reduce((sum, group) => sum + group.remaining, 0);
  const total = groups.reduce((sum, group) => sum + group.total, 0);
  return { remaining, total, groups };
}

//#endregion

//#region 文本摊平与工具模拟

/** 无工具时拼接消息文本；有工具时在末尾附上工具协议。 */
export function flattenMessages(messages, options = {}) {
  const parts = [];
  const tools = Array.isArray(options.tools) ? options.tools : [];
  if (tools.length > 0) parts.push(`[Tool instructions]\n${toolInstructions(tools)}`);
  for (const message of Array.isArray(messages) ? messages : []) {
    const text = flattenContent(message?.content);
    const role = message?.role;
    // assistant 消息可能只有 tool_calls 没有正文（text 为空）——不能整条跳过。
    const hasToolCalls = role === "assistant" && Array.isArray(message?.tool_calls) && message.tool_calls.length > 0;
    if (text === "" && !hasToolCalls) continue;
    if (role === "system" || role === "developer") parts.push(`[System]\n${text}`);
    else if (role === "assistant") {
      // 历史里的 tool_calls 还原成同样的标记，避免下一轮模型忘记它调用过工具
      const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
      if (calls.length > 0) {
        const fences = calls.map((call) => {
          const name = call?.function?.name;
          const rawArgs = call?.function?.arguments;
          let args = {};
          try { args = typeof rawArgs === "string" ? JSON.parse(rawArgs) : rawArgs ?? {}; } catch { args = {}; }
          return `${TOOL_CALL_OPEN}${JSON.stringify({ name, arguments: args })}${TOOL_CALL_CLOSE}`;
        });
        parts.push(`[Assistant]\n${text}${text === "" ? "" : "\n"}${fences.join("\n")}`);
      } else if (text !== "") {
        parts.push(`[Assistant]\n${text}`);
      }
    } else if (role === "tool") {
      parts.push(`[Tool result: ${typeof message?.name === "string" ? message.name : "tool"}]\n${text}`);
    } else {
      parts.push(`[User]\n${text}`);
    }
  }
  if (tools.length > 0) parts.push(TOOL_CALL_REMINDER);
  return parts.join("\n\n");
}

function flattenContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const pieces = [];
  for (const part of content) {
    if (part === null || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string") pieces.push(part.text);
    else if (part.type === "image_url") pieces.push("[图片输入暂不支持：本渠道只发送文本]");
  }
  return pieces.join("\n");
}

/** 模型发回的工具调用块定界符。 */
export const TOOL_CALL_OPEN = "[TOOL_CALL]";
export const TOOL_CALL_CLOSE = "[/TOOL_CALL]";

/** 只看启用的工具（deferLoading 的不在本轮）。 */
export function activeTools(tools) {
  return (Array.isArray(tools) ? tools : []).filter(
    (tool) => tool !== null && typeof tool === "object" && typeof tool.name === "string" && tool.name !== "" && tool.deferLoading !== true,
  );
}

/** 写入提示词的工具契约。 */
export function toolInstructions(tools) {
  const defs = activeTools(tools).map((tool) => ({
    name: tool.name,
    description: typeof tool.description === "string" ? tool.description : "",
    parameters: tool.parameters !== null && typeof tool.parameters === "object" ? tool.parameters : { type: "object", properties: {} },
  }));
  return [
    "你可以使用下面的工具完成任务（例如执行终端命令、读写文件、查询信息）。You have the tools below; use them whenever the task needs one.",
    "TOOL DEFINITIONS (JSON):",
    JSON.stringify(defs),
    "",
    "To call a tool, emit exactly one block in this form, with nothing else inside it:",
    `${TOOL_CALL_OPEN}{"name":"<exact tool name>","arguments":{...JSON matching that tool's parameters...}}${TOOL_CALL_CLOSE}`,
    "",
    "Rules:",
    '- "name" must be copied exactly from the definitions.',
    '- "arguments" must be a JSON object valid against that tool\'s "parameters" schema.',
    "- Do not wrap the marker in markdown fences and do not add commentary inside it.",
    "- Emit one marker per call; several calls may appear one after another.",
    "- If no tool is needed, answer normally with no marker at all.",
  ].join("\n");
}

/** 把协议说明放到提示词最后（豆包对尾部指令更敏感）。 */
export const TOOL_CALL_REMINDER = [
  "",
  "[System: act, do not explain] You have real executable tools listed above.",
  `If this task needs an action, emit exactly one ${TOOL_CALL_OPEN}{"name":"<exact name>","arguments":{...}}${TOOL_CALL_CLOSE} block now.`,
  "Do NOT claim you lack access or ask the user to run it themselves. Use plain prose only when the task truly needs no action.",
].join("\n");

/** 文本尾部里"可能是标记前缀"的最长长度（流式时先扣住，避免把标记切碎发出去）。 */
export function heldMarkerPrefix(text, marker) {
  const max = Math.min(text.length, marker.length - 1);
  for (let n = max; n > 0; n -= 1) {
    if (text.slice(text.length - n) === marker.slice(0, n)) return n;
  }
  return 0;
}

function parseToolCallPayload(jsonText) {
  const payload = tryJson(jsonText);
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const name = typeof payload.name === "string" ? payload.name.trim() : "";
  if (name === "") return undefined;
  let args = payload.arguments;
  if (args === undefined || args === null) args = {};
  const argumentsString = typeof args === "string" ? args : JSON.stringify(args);
  return { name, arguments: argumentsString };
}

/**
 * 流式工具调用翻译器。
 *
 * 文本里 `[TOOL_CALL]…[/TOOL_CALL]` 包着的 JSON 转成 OpenAI 的 tool_calls 分块；
 * 标记之外的文本原样输出。未闭合的标记在流结束时按普通文本输出（不丢模型的话）。
 *
 * ## 为什么一次调用只出一个分块
 *
 * OpenAI 流式协议里，一次工具调用通常拆成「首片（id+name+空 arguments）+ 若干参数片」，
 * 靠 `index` 累积。但**我们的参数是豆包一次性给出的完整 JSON**，没有分片可言 ——
 * 拆开只会制造"首片字段缺失"的风险（早期版本就踩过：`block-start` 片里没有
 * `id`/`name`，下游拿到 `undefined`，工具名丢失）。
 *
 * 所以每个调用发**一个**分片，`id` / `name` / `arguments` 齐全；`index` 从 0 连续编号
 * （下游按 index 归属，不做 `index - 1000` 之类的换算）。
 */
export function createToolCallStream(options = {}) {
  const active = activeTools(options.tools).length > 0;
  const allowed = new Set(activeTools(options.tools).map((tool) => tool.name));
  let buffer = "";
  let callCount = 0;

  return {
    get hasCalls() {
      return callCount > 0;
    },
    *feed(text) {
      if (!active) {
        if (text) yield { type: "text", text };
        return;
      }
      if (text) buffer += text;
      yield* drain(false);
    },
    *end() {
      if (!active) return;
      yield* drain(true);
    },
  };

  function* drain(final) {
    for (;;) {
      if (buffer === "") return;
      const open = buffer.indexOf(TOOL_CALL_OPEN);
      if (open < 0) {
        if (final) {
          const rest = buffer;
          buffer = "";
          if (rest !== "") yield { type: "text", text: rest };
          return;
        }
        const held = heldMarkerPrefix(buffer, TOOL_CALL_OPEN);
        const cut = buffer.length - held;
        if (cut > 0) {
          const text = buffer.slice(0, cut);
          buffer = buffer.slice(cut);
          yield { type: "text", text };
        }
        return;
      }
      if (open > 0) {
        const text = buffer.slice(0, open);
        buffer = buffer.slice(open);
        yield { type: "text", text };
      }
      const bodyStart = TOOL_CALL_OPEN.length;
      const close = buffer.indexOf(TOOL_CALL_CLOSE, bodyStart);
      if (close < 0) {
        if (final) {
          const rest = buffer;
          buffer = "";
          yield { type: "text", text: rest };
        }
        return;
      }
      const jsonText = buffer.slice(bodyStart, close);
      buffer = buffer.slice(close + TOOL_CALL_CLOSE.length);
      const call = parseToolCallPayload(jsonText);
      // 模型调用了本轮未声明的工具名：当成普通文本透出（不执行未授权工具）。
      if (call !== undefined && allowed.has(call.name)) {
        const id = `call_doubao_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
        const callIndex = callCount;
        callCount += 1;
        yield { type: "tool-call", index: callIndex, id, name: call.name, arguments: call.arguments };
      } else {
        yield { type: "text", text: `${TOOL_CALL_OPEN}${jsonText}${TOOL_CALL_CLOSE}` };
      }
    }
  }
}

//#endregion

//#region 适配器

/** pi-ai 的 auth 平面在本插件里必须惰性：认证只走 shim 的共享密钥。 */
const INERT_AUTH = {
  credentials: {
    async read() {},
    async list() { return []; },
    async modify() { throw new Error("dsh-doubao-connect: the doubao route has no pi-ai credential lifecycle"); },
    async delete() {},
  },
  authContext: {
    async env() {},
  },
};

/** pi-ai 模型描述里要显式写 0，否则计费面板按未知价格处理。 */
const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
/**
 * 图片预算：与另外三家**逐字相同**的宿主默认值。
 *
 * 本渠道只发文本（带图请求在 shim 里降级成文字提示），所以这些值不会被真正用到 ——
 * 但**不能写 0**：`probes/verify-image-budget-dsh03.mjs` 按 DSH 0.3 的公式
 * `floor(maxRequestImageBytes / requestImageBudgetCount / 4) * 3` 复算，必须是正整数，
 * 写 0 会让带图请求在宿主侧算出 0 字节预算然后抛错，而不是走到我们的降级提示。
 */
const REQUEST_IMAGE_BUDGETS = {
  maxRequestImageBytes: 20971520,
  requestImagePixelBudget: 4194304,
  requestImageMaxBytes: 1048576,
  maxImageBytes: 1048576,
  requestImageBudgetCount: 20,
  maxRequestImages: 50,
  imageOffloadCountQuantum: 10,
};

/** 把豆包思考档位列表映射成 pi-ai 的 `thinkingLevelMap`。 */
export function thinkingLevelMap(entry) {
  const levels = Array.isArray(entry?.levels) && entry.levels.length > 0 ? entry.levels : [3, 4, 5];
  const ids = levels.map((level) => LEVEL_EFFORT_ID[level]).filter(Boolean);
  if (ids.length === 0) return { reasoning: false };
  const offered = new Set(ids);
  const pick = (id) => (offered.has(id) ? id : null);
  const lowest = ids[0];
  return {
    reasoning: true,
    thinkingLevelMap: {
      // 豆包没有"关思考"的独立档位；off/minimal 映射到该模型最弱一档
      off: lowest,
      minimal: lowest,
      low: pick("low") ?? lowest,
      medium: pick("medium"),
      high: pick("high"),
      xhigh: pick("xhigh"),
      max: pick("max"),
    },
  };
}

/** 模型名字上带倍率（DSH 模型下拉只渲染 name）。 */
function withRateName(entry) {
  const base = entry.name ?? entry.id;
  return entry.rate === undefined ? base : `${base} · ${entry.rate}`;
}

/** 组装 pi-ai provider + DSH adapter。 */
export function createDoubaoAdapter(options = {}) {
  const { shim, catalog, store } = options;
  const providerId = options.providerId ?? DOUBAO_PROVIDER;
  const displayName = options.displayName ?? DOUBAO_DISPLAY_NAME;
  const hidden = options.hidden ?? (() => []);

  const buildModels = () => {
    const baseUrl = `${shim.baseUrl()}/v1`;
    const isHidden = hiddenMatcher(hidden());
    return catalog.current().filter((entry) => !isHidden(entry.id)).map((entry) => ({
      id: entry.id,
      name: withRateName(entry),
      api: "openai-completions",
      provider: providerId,
      baseUrl,
      input: ["text"],
      ...thinkingLevelMap(entry),
      cost: NO_COST,
      contextWindow: entry.contextWindow ?? 131072,
      maxTokens: 32000,
      compat: { maxTokensField: "max_tokens" },
    }));
  };

  const provider = {
    ...createProvider({
      id: providerId,
      name: displayName,
      auth: {
        apiKey: {
          name: "Doubao CN回环凭据（由插件自己维护，无需填写）",
          async resolve({ credential }) {
            const apiKey = credential?.key;
            return apiKey === undefined || apiKey.length === 0 ? undefined : { auth: { apiKey }, source: "Doubao CN" };
          },
        },
      },
      models: buildModels(),
      api: openAICompletionsApi(),
    }),
    getModels: () => buildModels(),
  };

  const profile = {
    provider: providerId,
    displayName,
    streamIdleTimeoutMs: DOUBAO_STREAM_IDLE_TIMEOUT_MS,
    retryPolicy: resolveRetryPolicy({ mode: "normal", maxRetries: 2, retryableCodes: ["TRANSPORT", "TIMEOUT", "SERVER"], backoff: { initialDelayMs: 2000, maxDelayMs: 15000, jitterRatio: 0.2 } }, "dsh-doubao-connect retryPolicy"),
    configuredMaxTokens: new Map(),
    modelErrors: new Map(),
    ...REQUEST_IMAGE_BUDGETS,
    piProvider: provider,
  };
  let profiles = new Map([[providerId, profile]]);
  return {
    adapter: new PiAiAdapter({
      profiles: () => profiles,
      auth: INERT_AUTH,
      resolveApiKey: async () => shim.token(),
      resolveAttachments: options.resolveAttachments,
    }),
    invalidate: () => { profiles = new Map([[providerId, profile]]); },
  };
}

//#endregion

//#region 回环 shim（OpenAI → 豆包三行帧 SSE）

/** 业务错误归一成 DSH 能识别的失败种类。 */
function failureKind(kind) {
  if (kind === "risk") return "RATE_LIMIT";
  if (kind === "auth") return "AUTH";
  if (kind === "aborted") return "ABORTED";
  if (kind === "network") return "TRANSPORT";
  return "SERVER";
}

/** 回环 OpenAI shim：随机端口 + 每进程随机 bearer，只服务本机 pi-ai 请求。 */
export function createDoubaoShim(options) {
  const { client, catalog, store, logger } = options;
  const SHARED_SECRET = randomBytes(32).toString("base64url");
  /** 每个账号的模型会话 id（首轮 ack 后复用，让豆包把多轮上下文续上）。 */
  const conversations = new Map();

  function bearerOk(req) {
    const header = req.headers.authorization;
    if (typeof header !== "string") return false;
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (match === null) return false;
    const given = Buffer.from(match[1]);
    const expected = Buffer.from(SHARED_SECRET);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  function writeOpenAIError(res, status, code, message) {
    writeJson(res, status, { error: { message, type: code, code } });
  }

  const server = createServer((req, res) => { handle(req, res); });
  const ready = new Promise((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  server.listen(0, "127.0.0.1");
  const baseUrl = () => {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("dsh-doubao-connect: shim 没有监听地址");
    return `http://127.0.0.1:${address.port}`;
  };

  async function handle(req, res) {
    try {
      if (!hostIsLoopback(req.headers.host)) { writeOpenAIError(res, 403, "host_not_allowed", "Host 必须是回环地址"); return; }
      if (!originIsLoopback(req.headers.origin)) { writeOpenAIError(res, 403, "origin_not_allowed", "Origin 必须是回环地址"); return; }
      if (!bearerOk(req)) { writeOpenAIError(res, 401, "unauthorized", "Authorization bearer 缺失或不匹配"); return; }
      const url = req.url ?? "/";
      if (req.method === "GET" && (url === "/healthz" || url === "/healthz/")) { writeJson(res, 200, { ok: true }); return; }
      if (req.method === "GET" && (url === "/v1/models" || url === "/v1/models/")) {
        writeJson(res, 200, {
          object: "list",
          data: catalog.current().map((model) => ({ id: model.id, object: "model", created: 0, owned_by: DOUBAO_PROVIDER })),
        });
        return;
      }
      if (req.method === "POST" && (url === "/v1/chat/completions" || url === "/v1/chat/completions/")) {
        await chatCompletions(req, res);
        return;
      }
      writeOpenAIError(res, 404, "not_found", `no such route: ${req.method} ${url}`);
    } catch (error) {
      if (!res.headersSent) writeOpenAIError(res, 500, "internal", briefMessage(error));
      else {
        try { res.end(); } catch { /* ignore */ }
      }
    }
  }

  async function chatCompletions(req, res) {
    if (typeof req.headers["content-type"] !== "string" || !req.headers["content-type"].toLowerCase().includes("application/json")) {
      writeOpenAIError(res, 415, "unsupported_media_type", "Content-Type 必须是 application/json");
      return;
    }
    // 客户端断开时 abort 上游（判据是 res 的 close，见 shared/http.js）
    const controller = new AbortController();
    abortOnClientDisconnect(res, controller);

    let request;
    try {
      request = JSON.parse((await readBody(req)).toString("utf8"));
    } catch {
      writeOpenAIError(res, 400, "invalid_json", "请求体不是合法 JSON");
      return;
    }
    const credential = store.read();
    if (credential === undefined) {
      writeOpenAIError(res, 401, "AUTH", "Doubao CN未登录：请运行 node scripts/doubao-login.mjs 扫码登录");
      return;
    }
    const modelId = typeof request.model === "string" ? request.model : "";
    if (isSubscriptionOnly(modelId)) {
      writeOpenAIError(res, 403, "SUBSCRIPTION_REQUIRED", "Doubao CN 2.1 Pro 仅限订阅用户，请选择其他模型");
      return;
    }
    const entry = catalog.find(modelId) ?? catalog.findByKey(modelId) ?? catalog.current()[0];
    if (entry === undefined) {
      writeOpenAIError(res, 400, "INVALID_MODEL", `未知模型：${modelId}`);
      return;
    }
    const wantedEffort = typeof request.reasoning_effort === "string" ? request.reasoning_effort : undefined;
    const effortLevel = wantedEffort !== undefined && EFFORT_ID_LEVEL[wantedEffort] !== undefined
      ? EFFORT_ID_LEVEL[wantedEffort]
      : undefined;
    const tools = Array.isArray(request.tools) ? request.tools.filter((tool) => tool?.type === "function" && typeof tool?.function?.name === "string").map((tool) => ({
      name: tool.function.name,
      description: typeof tool.function.description === "string" ? tool.function.description : "",
      parameters: tool.function.parameters ?? { type: "object", properties: {} },
    })) : [];

    const prompt = flattenMessages(request.messages, { tools });
    const conversationId = conversations.get(credential.identity.deviceId) ?? "";

    let result;
    try {
      result = await client.chatStream(credential, entry, prompt, {
        effortLevel,
        think: wantedEffort !== undefined && wantedEffort !== "off",
        conversationId,
        signal: controller.signal,
      });
    } catch (error) {
      writeOpenAIError(res, 502, "SERVER", briefMessage(error));
      return;
    }
    if (!result.ok) {
      const status = result.kind === "risk" ? 429 : result.kind === "auth" ? 401 : result.kind === "aborted" ? 499 : 502;
      writeOpenAIError(res, status, failureKind(result.kind), result.message);
      return;
    }

    /**
     * 成功路径：**先预读首事件，再决定写不写 200 响应头**。
     *
     * 豆包把风控/登录失效放在 HTTP 200 的 `STREAM_ERROR` 帧里（和 Trae 的 4011 同类）。
     * 如果先把 200 写出去，就只能把错误塞进流内正文 —— 宿主看到的是「模型说了一句话然后
     * 结束」，既不知道该归哪一类错误，也不会按 429/401 处理（面板显示"上游错误"、
     * 重试逻辑还可能再打一轮）。先预读就能在写头之前把它升级成正经的 HTTP 错误。
     */
    let iterator;
    let firstEvent;
    try {
      iterator = readDoubaoEvents(result.response.body)[Symbol.asyncIterator]();
      const first = await iterator.next();
      firstEvent = first.done ? undefined : first.value;
    } catch (error) {
      writeOpenAIError(res, 502, "TRANSPORT", `Doubao CN流读取失败：${briefMessage(error)}`);
      return;
    }
    if (firstEvent !== undefined && firstEvent.type === "error") {
      const status = RISK_CODES.has(firstEvent.code) ? 429 : AUTH_CODES.has(firstEvent.code) ? 401 : 502;
      const kind = status === 429 ? "risk" : status === 401 ? "auth" : "upstream";
      // 上游流到此为止，主动取消，避免连接挂住。
      try { await result.response.body.cancel(); } catch { /* 已结束 */ }
      writeOpenAIError(res, status, failureKind(kind), describeDoubaoFailure(200, firstEvent.code, firstEvent.message));
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    await translateStream({
      iterator,
      firstEvent,
      res,
      model: entry.id,
      tools,
      conversationKey: credential.identity.deviceId,
      signal: controller.signal,
      logger,
    });
  }

  /**
   * 豆包 SSE → OpenAI SSE（响应头已写、首个事件已预读）。
   *
   * 首事件的错误已在 `chatCompletions` 里升级成 HTTP 错误；这里只处理**流中途**的错误：
   * 补一条可见的错误正文 + `finish_reason: "error"`，不静默收尾（与 Trae 的处理一致）。
   */
  async function translateStream({ iterator, firstEvent, res, model, tools, conversationKey, signal, logger }) {
    const id = `chatcmpl-doubao-${randomBytes(8).toString("hex")}`;
    const created = Math.floor(Date.now() / 1000);
    const encoder = new TextEncoder();
    let sawToolCall = false;
    let finished = false;

    const chunk = (delta, finishReason) => {
      const payload = { id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finishReason ?? null }] };
      return encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
    };
    /** 用 Node 的 res 写字节（纯 http，不需要 ReadableStream）。 */
    const write = (bytes) => {
      if (res.writableEnded) return;
      try { res.write(bytes); } catch { /* 客户端已断开 */ }
    };
    const finish = (reason) => {
      if (finished) return;
      finished = true;
      write(chunk({}, reason));
      write(encoder.encode("data: [DONE]\n\n"));
      try { res.end(); } catch { /* ignore */ }
    };

    const toolStream = createToolCallStream({ tools });
    const emitPiece = (piece) => {
      if (piece.type === "text") {
        if (piece.text !== "") write(chunk({ content: piece.text }));
        return;
      }
      if (piece.type === "tool-call") {
        // 一次调用一个分片：id / name / arguments 齐全（理由见 createToolCallStream）。
        sawToolCall = true;
        write(chunk({
          tool_calls: [{
            index: piece.index,
            id: piece.id,
            type: "function",
            function: { name: piece.name, arguments: piece.arguments },
          }],
        }));
      }
    };

    let errorHint;
    try {
      /** 处理一个事件，返回 true 表示流已结束。 */
      const handleEvent = (event) => {
        if (event.type === "meta") {
          if (conversationKey !== undefined && typeof event.conversationId === "string" && event.conversationId !== "") {
            conversations.set(conversationKey, event.conversationId);
          }
          return false;
        }
        if (event.type === "delta") {
          for (const piece of toolStream.feed(event.text)) emitPiece(piece);
          return false;
        }
        if (event.type === "reasoning") {
          write(chunk({ reasoning_content: event.text }));
          return false;
        }
        if (event.type === "error") {
          const message = describeDoubaoFailure(200, event.code, event.message);
          errorHint = message;
          write(chunk({ content: `\n\n[Doubao CN错误] ${message}` }));
          return false;
        }
        if (event.type === "end") return true;
        return false;
      };

      const settle = () => {
        for (const piece of toolStream.end()) emitPiece(piece);
        if (errorHint !== undefined) finish("error");
        else finish(sawToolCall ? "tool_calls" : "stop");
      };

      if (firstEvent === undefined) {
        // 上游一个事件都没有：按正常结束收尾（不是错误 —— 空回复由宿主自己判）
        settle();
        return;
      }
      if (handleEvent(firstEvent)) {
        settle();
        return;
      }
      for (;;) {
        const next = await iterator.next();
        if (next.done) break;
        if (handleEvent(next.value)) break;
      }
      // 收到 SSE_REPLY_END 或流自然结束：冲刷剩余文本并收尾
      settle();
    } catch (error) {
      if (signal?.aborted === true) {
        logger?.warn?.("dsh-doubao-connect: 客户端取消，结束本轮");
        finish("stop");
        return;
      }
      logger?.warn?.(`dsh-doubao-connect: Doubao CN流中断 — ${briefMessage(error)}`);
      if (!finished) {
        write(chunk({ content: `\n\n[Doubao CN上游中断] 本轮回答未完成：${briefMessage(error).slice(0, 200)}。可重试一次。` }));
        finish("error");
      }
    }
  }

  return {
    ready,
    baseUrl,
    token: () => SHARED_SECRET,
    close: () => new Promise((resolve, reject) => {
      server.close(() => resolve());
      server.closeAllConnections();
      server.once("error", reject);
    }),
  };
}

//#endregion

//#region 状态路由（供面板读取）

export const DOUBAO_STATUS_ROUTE = "/plugins/dsh-doubao-connect/status";
export const DOUBAO_CHECKIN_ROUTE = "/plugins/dsh-doubao-connect/checkin";

/**
 * 组装给面板的状态文档（与另外三条渠道同构）。
 *
 * 额度是"尽力而为"：上游失败时降级成 `quotaError`，不 500 整份文档。
 * 状态查询不触发领取。
 */
export async function doubaoWebStatus(deps) {
  const base = { provider: DOUBAO_PROVIDER, channel: DOUBAO_DISPLAY_NAME };
  const credential = deps.store.read();
  if (credential === undefined) {
    return { ...base, status: "signed-out", credentialFile: deps.store.path() };
  }
  const models = deps.catalog.current();
  const doc = {
    ...base,
    status: "signed-in",
    account: credential.account?.name,
    credentialFile: deps.store.path(),
    savedAt: credential.savedAt,
    catalogSource: deps.catalog.source(),
    catalogFetchedAt: deps.catalog.fetchedAt() === 0 ? undefined : new Date(deps.catalog.fetchedAt()).toISOString(),
    modelCount: models.length,
    models: models.map((model) => ({
      id: model.id,
      name: model.name,
      ...model.rate === undefined ? {} : { rate: model.rate },
      isReasoning: Array.isArray(model.levels) && model.levels.length > 0,
      contextWindow: model.contextWindow,
    })),
  };
  await Promise.all([
    deps.client.fetchQuota(credential).then(v => { doc.credits = v; }, e => { doc.quotaError = briefMessage(e); }),
    doubaoCheckinAction(deps).then(v => { doc.checkin = v; }, e => { doc.checkin = { state: "failed", message: briefMessage(e) }; }),
  ]);
  return doc;
}

export function dailyStatus(payload) {
  const tasks = payload?.data?.tasks ?? payload?.data?.campaign_group?.tasks;
  if (!Array.isArray(tasks)) throw new Error("未获取到签到任务列表");
  const task = tasks.find(t => t?.campaign_code === "daily_signin" || t?.task_kind === "daily_signin");
  if (!task) return { state: "unsupported", message: "当前账号没有每日签到活动" };
  const daily = task.daily_checkin;
  if (typeof daily?.checked_in_today !== "boolean") throw new Error("签到状态缺失");
  const reward = Number(daily.reward?.reward_amount);
  const info = Number.isFinite(reward) && reward > 0 ? { reward } : {};
  if (daily.checked_in_today) return { state: "already-claimed", ...info };
  if (Number(task.task_status) === 2 || (Number(task.task_status) === 1 && Number(task.reward_mode) === 2)) {
    return { state: "claimable", ...info };
  }
  return { state: "unsupported", message: "今天暂不满足签到条件" };
}

const activityUrl = "https://www.doubao.com/pc/agent-explore?enter_method=fixed_entry";
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// 复用扫码时的独立配置，Chrome 自选回环端口。只点击页面实际开放的每日签到按钮。
async function headlessDaily(session) {
  const dir = join(resolveDshHome(), "doubao-browser-profile");
  if (!existsSync(join(dir, "Local State")) || existsSync(join(dir, "SingletonLock"))) return false;
  const exe = findBrowser();
  if (!exe) return false;
  const child = spawn(exe, ["--headless=new", "--no-first-run", "--no-default-browser-check",
    "--remote-debugging-port=0", "--user-data-dir=" + dir, activityUrl], { stdio: ["ignore", "ignore", "pipe"] });
  session.close = () => { if (child.pid && child.exitCode === null) child.kill(); };
  const port = await new Promise(resolve => {
    const timer = setTimeout(() => finish(0), 4000);
    function finish(value) { clearTimeout(timer); resolve(value); }
    child.once("error", () => finish(0));
    child.once("exit", () => finish(0));
    child.stderr.on("data", chunk => {
      const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(String(chunk));
      if (match) finish(Number(match[1]));
    });
  });
  if (!port) return false;
  for (let n = 0; n < 10; n++) {
    await pause(250);
    const result = await clickDailyButton(port, true);
    if (result !== "loading") return result;
  }
  return false;
}

async function clickDailyButton(port, wait = false) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  const base = "127.0.0.1:" + port;
  const response = await fetch("http://" + base + "/json/list", { redirect: "error", signal: AbortSignal.timeout(1200) });
  const pages = (await response.json()).filter(t => t.type === "page" && /^https:\/\/www\.doubao\.com\/pc\/agent-explore(?:[?#]|$)/.test(t.url));
  if (wait && !pages[0]?.title) return "loading";
  if (pages.length !== 1) return false;
  const url = new URL(pages[0].webSocketDebuggerUrl);
  if (url.protocol !== "ws:" || url.host !== base || !url.pathname.startsWith("/devtools/page/")) return false;
  const expression = `(async () => {
    for (let n = 0; n < ${wait ? 24 : 1}; n++) {
      if (document.body?.innerText.includes("仅支持在豆包电脑版参与")) return "desktop-only";
      if (location.origin !== "https://www.doubao.com" || location.pathname !== "/pc/agent-explore") return false;
      const card = document.querySelector('[data-reward-code="daily_signin"]');
      const button = [...(card?.querySelectorAll('button,[role="button"]') ?? [])].find(b =>
        /^(立即签到|签到|领取|立即领取)$/.test(b.innerText.trim()) && !b.disabled &&
        b.getAttribute("aria-disabled") !== "true" && b.getClientRects().length);
      if (!button) { await new Promise(r => setTimeout(r, 250)); continue; }
      button.click();
      return true;
    }
    return false;
  })()`;
  return new Promise((resolve) => {
    const socket = new WebSocket(url.href);
    const timer = setTimeout(() => finish(false), wait ? 7000 : 3000);
    function finish(value) {
      clearTimeout(timer);
      resolve(value);
      if (socket.readyState < 2) socket.close();
    }
    socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
    socket.onmessage = e => {
      const reply = tryJson(e.data);
      if (reply?.id === 1) finish(reply.result?.result?.value === "desktop-only" ? "desktop-only" : reply.result?.result?.value === true);
    };
    socket.onerror = socket.onclose = () => finish(false);
  });
}

const browserCooldown = new WeakMap();
const pendingCheckins = new WeakMap();
export async function doubaoCheckinAction(deps, method = "GET") {
  const credential = deps.store.read();
  if (!credential) return { state: "signed-out" };
  const inspect = () => deps.client.fetchDaily(credential);
  if (method !== "POST") return inspect();
  if (pendingCheckins.has(deps)) return pendingCheckins.get(deps);
  const run = async () => {
    const before = await inspect();
    if (before.state !== "claimable") return before;
    const session = {};
    try {
      let clicked = false;
      try {
        clicked = deps.clickDaily ? await deps.clickDaily() : await clickDailyButton(Number(process.env.DSH_DOUBAO_CDP_PORT ?? 9222));
      } catch { /* 没有电脑版 */ }
      if (clicked !== true) {
        const previous = browserCooldown.get(deps);
        if (previous && previous.until > Date.now() && previous.savedAt === credential.savedAt) {
          clicked = previous.reason;
        } else {
          try { clicked = await (deps.headlessDaily ?? headlessDaily)(session); }
          catch { clicked = false; }
          const ttl = clicked === "desktop-only" ? 3600000 : 300000;
          browserCooldown.set(deps, { savedAt: credential.savedAt, until: Date.now() + ttl, reason: clicked === true ? false : clicked });
        }
      }
      if (clicked !== true) return {
        state: "manual-required",
        message: (clicked === "desktop-only" ? "官方活动页仅允许电脑版参与" : "未找到可用签到按钮，请在电脑版领取") +
          (before.reward ? "（+" + before.reward + "）" : ""),
        campaignUrl: activityUrl,
      };
      for (const delay of [800, 1600]) {
        await new Promise(resolve => setTimeout(resolve, delay));
        if ((await inspect()).state === "already-claimed") {
          return { state: "claimed", reward: before.reward, message: "今日签到已确认" };
        }
      }
      return { state: "failed", message: "未确认到账，请核对电脑版账号和签到状态" };
    } finally {
      session.close?.();
    }
  };
  const pending = run().finally(() => pendingCheckins.delete(deps));
  pendingCheckins.set(deps, pending);
  return pending;
}

/** 两个路由的共用外壳：loopback 守卫 + 方法/异常归一。 */
function doubaoRouteHandler(handle) {
  return async (req, res) => {
    if (req.method !== "GET" && req.method !== "POST") {
      writeJson(res, 405, { error: "method not allowed" });
      return;
    }
    if (!loopbackRequest(req)) {
      writeJson(res, 403, { error: "request-not-trusted" });
      return;
    }
    try {
      writeJson(res, 200, await handle(req.method));
    } catch (error) {
      writeJson(res, 500, { error: briefMessage(error) });
    }
  };
}

/** 注册 `/plugins/dsh-doubao-connect/{status,checkin}`；webServer 缺失时整段跳过。 */
export function registerDoubaoStatusRoutes(ctx, deps) {
  for (const [path, handle] of [
    [DOUBAO_STATUS_ROUTE, () => doubaoWebStatus(deps)],
    [DOUBAO_CHECKIN_ROUTE, method => doubaoCheckinAction(deps, method)],
  ]) {
    ctx.effect(() => {
      // auth:anonymous —— 仅 status/checkin（hub 扇出目标）；仍有 loopback 守卫。
      const dispose = ctx.webServer.register({ kind: "exact", path, auth: "anonymous", handler: doubaoRouteHandler(handle) });
      return () => { dispose(); };
    }, `dsh-doubao-connect: ${path}`);
  }
}

//#endregion

//#region 插件入口

/**
 * [dsh-connect] 面板下发的"禁用模型"钩子。
 * provider 自己不知道面板的存在；lib/index.js 启动时用 setExternalHidden 注入。
 */
let externalHidden = () => [];
export function setExternalHidden(fn) {
  externalHidden = typeof fn === "function" ? fn : () => [];
}

/** 兜底强刷句柄（面板「更新模型」走它）。 */
let forceRefreshImpl = null;

export function apply(ctx, config) {
  let stopped = false;
  const current = () => config ?? {};
  const logger = ctx.logger;

  const store = createCredentialStore({ logger });
  const catalog = createCatalog({ logger });
  const client = createDoubaoClient({ logger });
  const shim = createDoubaoShim({ client, catalog, store, logger });

  ctx.inject(["webServer"], (webCtx) => {
    if (stopped) return;
    try {
      registerDoubaoStatusRoutes(webCtx, { store, catalog, client });
    } catch (error) {
      logger?.warn?.("dsh-doubao-connect: 状态路由注册失败（渠道本身不受影响）", error);
    }
  });

  shim.ready.then(() => {
    if (stopped) return;
    const { adapter, invalidate } = createDoubaoAdapter({
      shim,
      catalog,
      store,
      hidden: () => externalHidden(DOUBAO_PROVIDER),
      /** 本渠道只发文本；附件仓库解析器仍传一个空实现（带图由 shim 降级成文字提示）。 */
      resolveAttachments: () => {
        const attachmentStore = ctx.get("attachments");
        return attachmentStore === undefined ? undefined : withLegacyImageBudget(attachmentStore, REQUEST_IMAGE_BUDGETS.requestImagePixelBudget);
      },
    });
    const release = ctx.llm.registerAdapter([DOUBAO_PROVIDER], adapter);
    try {
      ctx.effect(() => () => { release(); shim.close(); });
    } catch {
      release();
      shim.close();
    }

    const refresh = async () => {
      if (stopped) return;
      const credential = store.read();
      if (credential === undefined) {
        writeState({ ready: false, provider: DOUBAO_PROVIDER, shim: shim.baseUrl(), signedIn: false, credentialFile: store.path() }, logger);
        return;
      }
      if (catalog.isStale()) {
        try {
          const payload = await client.fetchBrief(credential);
          catalog.applyBrief(payload);
        } catch (error) {
          catalog.markFailed(error);
          logger?.warn?.(`dsh-doubao-connect: 目录刷新失败（沿用现有目录）— ${briefMessage(error)}`);
        }
      }
      if (stopped) return;
      invalidate();
      try {
        ctx.emit("llm/adapters-updated");
      } catch (error) {
        logger?.warn?.("dsh-doubao-connect: 广播模型列表更新失败", error);
      }
      const models = catalog.current();
      writeState({
        ready: true,
        provider: DOUBAO_PROVIDER,
        shim: shim.baseUrl(),
        signedIn: true,
        credentialFile: store.path(),
        catalogSource: catalog.source(),
        modelCount: models.length,
        models: models.map((model) => ({ id: model.id, rate: model.rate })),
        catalogError: catalog.lastError(),
      }, logger);
      logger?.info?.(`dsh-doubao-connect: Doubao CN已就绪（${models.length} 个模型，目录来源 ${catalog.source()}）`);
    };

    refresh();
    const timer = setInterval(refresh, pollInterval(current()));
    timer.unref?.();
    ctx.effect(() => () => { clearInterval(timer); });

    forceRefreshImpl = async () => {
      const before = catalog.current();
      const credential = store.read();
      if (credential === undefined) return { source: catalog.source(), added: [], removed: [], count: before.length };
      try {
        const payload = await client.fetchBrief(credential);
        catalog.applyBrief(payload);
      } catch (error) {
        catalog.markFailed(error);
        throw error;
      }
      invalidate();
      try { ctx.emit("llm/adapters-updated"); } catch { /* ignore */ }
      const after = catalog.current();
      return {
        source: catalog.source(),
        ...diffCatalog(before, after, (entry) => (Array.isArray(entry?.levels) ? entry.levels.map(String) : undefined)),
      };
    };
  }).catch((error) => {
    logger?.error?.("dsh-doubao-connect: 回环 shim 启动失败", error);
  });

  ctx.effect(() => () => { stopped = true; });

  return {
    kind: "doubao",
    forceRefresh: async () => (forceRefreshImpl === null ? { notReady: true } : forceRefreshImpl()),
  };
}

//#endregion

export {
  FRAME_SEPARATOR,
  DOUBAO_PROVIDER,
  DOUBAO_DISPLAY_NAME,
  FALLBACK_UA,
  FALLBACK_CLIENT_VERSION,
  CHAT_ENDPOINT,
  BRIEF_ENDPOINT,
  QUOTA_ENDPOINT,
  RISK_CODES,
  AUTH_CODES,
  REQUIRED_COOKIE_NAMES,
  splitCookies,
  normalizeCredential,
  describeDoubaoFailure,
  readDoubaoEvents,
  doubaoAuthPath as authPath,
};

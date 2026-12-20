import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { attributionHeaders } from "@deepseek-ai/dsh-llm";
import builtin from "./builtin-catalog.json" with { type: "json" };
import { tryResolveApiKey } from "./apikey.js";
import { HARNESS_TOOL_TYPES } from "./harness.js";
import { displayName, sortModels, familyOf } from "./model-display.js";
import {
  probeNewModels,
  clearProbeCache,
  exportProbeCache,
  hydrateProbeCache,
} from "./capability-probe.js";

/** 阿里云百炼官方模型文档源：零 token 补充新模型的上下文窗口、最大输出与非对话模型分类。 */
export const DEFAULT_DOC_SOURCES = Object.freeze([
  "https://help.aliyun.com/zh/model-studio/text-generation-model",
  "https://help.aliyun.com/zh/model-studio/deepseek-api",
  "https://help.aliyun.com/zh/model-studio/models",
]);

const DOC_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const DOC_FETCH_TIMEOUT_MS = 8_000;
const MAX_DOC_HTML_BYTES = 5 * 1024 * 1024;

/** 非对话模型（生成/语音/视频/embedding）：出现在 /v1/models 但不接 chat/responses 协议，排除出对话目录。 */
export const NON_CHAT_PATTERNS = [
  // wan 系列含 wanx（如 wanx2.1-t2i-turbo，x 不是数字，/^wan\d/ 会漏，2026-11-13 修复）。
  // /^wanx?\d/ 还要求 x 后紧跟数字，wanx-v1 这种带连字符的写法仍会漏（2026-11-18 实测），补 /^wanx-/。
  /^wanx?\d/i, /^wan-/, /^wanx-/i, /^happywan/i, /^happyoyster/i, /^tripo/i,
  /^qwen-image/i, /^qwen-audio/i, /^decision-model/i,
  /^text-embedding/i, /^multimodal-embedding/i, /^gte-/i, /^paraformer/i, /^cosyvoice/i, /^sambert/i, /^qwen-tts/i, /^qwen3-tts/i,
  // ASR 是语音识别不是对话；qwen-audio 前缀罩不住 qwen3-asr-flash（2026-11-18 实测漏网并被付费探测）。
  /^qwen\d*-asr/i,
];

/** 用户排除规则的唯一语义：全等或前缀命中。mergeModels 与探测前的 newIds 过滤共用，别写第二套。 */
function isExcluded(excludes, id) {
  return excludes.some((pattern) => id === pattern || id.startsWith(pattern));
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

function materializeAbortSignal(value) {
  if (typeof value !== "function") return value;
  try { return value(); } catch { return AbortSignal.abort?.(); }
}

function progressSnapshot(completed, total) {
  const done = Math.max(0, Math.trunc(Number(completed) || 0));
  const all = Math.max(done, Math.trunc(Number(total) || 0));
  return { completed: done, total: all, percent: all > 0 ? Math.round((done / all) * 100) : 0 };
}

/**
 * 归一化模型基名键，用于将带日期快照的模型关联到同系列基座模型或官方文档条目：
 *   deepseek-v4.1-flash-1214 → deepseek-v4.1-flash
 *   deepseek-v4-1-flash-261017 → deepseek-v4.1-flash
 *   MiniMax/MiniMax-M4 → minimax-m4
 */
export function baseModelKey(id) {
  let s = String(id ?? "").trim().toLowerCase();
  if (!s) return "";
  if (s.includes("/")) s = s.slice(s.lastIndexOf("/") + 1);
  s = s
    .replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8}|\d{6}|\d{4})$/, "")
    .replace(/-(?:ga|latest|stable)$/, "");
  return s.replace(/(?<=\d)-(?=\d)/g, ".");
}

/** 默认动态目录快照路径（尊重 DSH_HOME，与 budget/feed 位于同一 ~/.dsh 目录）。 */
export function defaultCatalogCachePath() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  return path.join(home, ".qwen-token-plan-catalog-cache.json");
}

function loadCachedCatalog(cacheFile) {
  if (!cacheFile) return null;
  try {
    const raw = fs.readFileSync(cacheFile, "utf8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed?.models) || parsed.models.length === 0) return null;
    const valid = parsed.models.filter((m) =>
      m && typeof m === "object" && typeof m.id === "string" && m.id.trim()
      && Array.isArray(m.input) && Array.isArray(m.harnessTools));
    if (valid.length === 0) return null;
    return {
      models: valid.map((m) => ({ ...m, name: displayName(m.id) })),
      syncedAt: typeof parsed.syncedAt === "string" ? parsed.syncedAt : null,
      modelsUrl: typeof parsed.modelsUrl === "string" ? parsed.modelsUrl : null,
      nonChatIds: Array.isArray(parsed.nonChatIds)
        ? parsed.nonChatIds.map((id) => String(id).trim().toLowerCase()).filter(Boolean)
        : [],
      probes: parsed.probes && typeof parsed.probes === "object" ? parsed.probes : null,
    };
  } catch {
    return null;
  }
}

function saveCachedCatalog(cacheFile, payload, logger) {
  if (!cacheFile) return;
  const dir = path.dirname(cacheFile);
  const tmp = `${cacheFile}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    try { fs.chmodSync(tmp, 0o600); } catch { /* 平台不支持时忽略 */ }
    fs.renameSync(tmp, cacheFile);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    logger?.warn?.(`qwen-token-plan-full: 写入动态目录快照失败（${error instanceof Error ? error.message : String(error)}）`);
  }
}

async function readTextBounded(response, maxBytes = MAX_DOC_HTML_BYTES) {
  if (!response?.body?.getReader) {
    const text = await response.text();
    return text.length > maxBytes ? text.slice(0, maxBytes) : text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remain = maxBytes - total;
      if (remain <= 0) break;
      if (value.byteLength > remain) {
        chunks.push(decoder.decode(value.subarray(0, remain), { stream: false }));
        total += remain;
        break;
      }
      chunks.push(decoder.decode(value, { stream: true }));
      total += value.byteLength;
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } finally {
    void reader.cancel().catch(() => {});
  }
}

/** 清理 HTML 单元格文本。 */
function cleanCell(html) {
  return String(html ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/[\u200b\s]+/g, " ")
    .trim();
}

/**
 * 解析文档表格里的 token 数量字符串，如：
 *   "1M" → 1000000、"10M" → 10000000、"1024K" → 1048576、"256k" → 262144、
 *   "393,216" → 393216、"131,072 (非思考); 262,144（思考+输出）" → 262144。
 * 同一单元格有多个候选数值时取最大值（如思考模式与非思考模式上限并列）。
 */
export function parseTokenCount(raw, { min = 1024 } = {}) {
  // 先剔除日期与年份（如 2026-12-16、2026年），防止四位年份被误解析成 token 数。
  const text = String(raw ?? "")
    .replace(/\b(?:19|20)\d{2}[-/.]\d{1,2}(?:[-/.]\d{1,2})?\b/g, " ")
    .replace(/\b(?:19|20)\d{2}\s*年/g, " ");
  let best = 0;
  for (const m of text.matchAll(/(\d+(?:,\d{3})+|\d+(?:\.\d+)?)\s*([KkMm万])?(?![a-zA-Z0-9_])/g)) {
    const num = Number(m[1].replace(/,/g, ""));
    if (!Number.isFinite(num) || num <= 0) continue;
    const unit = (m[2] ?? "").toLowerCase();
    let val = num;
    if (unit === "m") val = Math.round(num * 1_000_000);
    else if (unit === "k") val = Math.round(num * 1024);
    else if (unit === "万") val = Math.round(num * 10_000);
    else val = Math.round(num);
    if (val >= min && val <= 100_000_000 && val > best) best = val;
  }
  return best >= min ? best : null;
}

function mergeDocSpec(map, key, patch) {
  if (!key) return;
  const prev = map.get(key) ?? {};
  const next = { ...prev };
  if (Number.isFinite(patch.contextWindow) && patch.contextWindow > (prev.contextWindow ?? 0)) {
    next.contextWindow = patch.contextWindow;
  }
  if (Number.isFinite(patch.maxTokens) && patch.maxTokens > (prev.maxTokens ?? 0)) {
    next.maxTokens = patch.maxTokens;
  }
  if (patch.supportsImage === true) next.supportsImage = true;
  if (typeof patch.reasoning === "boolean" && typeof prev.reasoning !== "boolean") {
    next.reasoning = patch.reasoning;
  }
  if (typeof patch.supportsBuiltinTools === "boolean" && typeof prev.supportsBuiltinTools !== "boolean") {
    next.supportsBuiltinTools = patch.supportsBuiltinTools;
  }
  map.set(key, next);
}

const NON_CHAT_CARD_RE = /视频生成|图像生成|语音合成|语音识别|语音转语音|向量|重排|世界探索|实时导演|角色演绎|3D生成|3D模型/i;
const CHAT_CARD_RE = /文本生成|推理|编程|低成本|视觉理解|全模态|对话|翻译|搜索/i;

/** 解析 HTML 表格行并展开 rowspan/colspan，避免跨行合并单元格导致列错位。 */
function parseHtmlTableGrid(tbl) {
  const trs = tbl.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? [];
  const grid = [];
  const activeSpans = []; // col -> { text, remaining }
  for (const tr of trs) {
    const row = [];
    let col = 0;
    const fillSpans = () => {
      while (activeSpans[col] && activeSpans[col].remaining > 0) {
        row[col] = activeSpans[col].text;
        activeSpans[col].remaining -= 1;
        if (activeSpans[col].remaining <= 0) activeSpans[col] = null;
        col += 1;
      }
    };
    fillSpans();
    for (const m of tr.matchAll(/<t[hd]\b([^>]*)>([\s\S]*?)<\/t[hd]>/gi)) {
      fillSpans();
      const attrs = m[1] ?? "";
      const text = cleanCell(m[2]);
      const rsMatch = /\browspan\s*=\s*["']?(\d+)/i.exec(attrs);
      const csMatch = /\bcolspan\s*=\s*["']?(\d+)/i.exec(attrs);
      const rowspan = Math.max(1, Math.min(50, rsMatch ? Number(rsMatch[1]) : 1));
      const colspan = Math.max(1, Math.min(20, csMatch ? Number(csMatch[1]) : 1));
      for (let c = 0; c < colspan; c += 1) {
        row[col + c] = text;
        if (rowspan > 1) activeSpans[col + c] = { text, remaining: rowspan - 1 };
      }
      col += colspan;
    }
    fillSpans();
    grid.push(row);
  }
  return grid;
}

/**
 * 从阿里云百炼官方文档 HTML 中解析模型规格（上下文窗口、最大输出、视觉输入、思考能力）
 * 与非对话模型集合（如视频生成 happywan、图像生成 wan*）。纯函数，便于离线单测。
 * @returns {{ exact: Map<string, object>, byBase: Map<string, object>, nonChatIds: Set<string> }}
 */
export function extractBailianDocSpecs(html) {
  const exact = new Map();
  const byBase = new Map();
  const nonChatIds = new Set();
  const text = String(html ?? "");
  if (!text) return { exact, byBase, nonChatIds };

  // 1) 解析 HTML 规格表格（text-generation-model / deepseek-api 等）
  const tables = text.match(/<table\b[\s\S]*?<\/table>/gi) ?? [];
  for (const tbl of tables) {
    const grid = parseHtmlTableGrid(tbl);
    if (grid.length < 2) continue;
    const header = grid[0];
    let modelCol = header.findIndex((h) => /模型\s*(?:ID|名称|代码)|model\s*(?:id|name)/i.test(h ?? ""));
    if (modelCol < 0) modelCol = header.findIndex((h) => /模型/i.test(h ?? ""));
    if (modelCol < 0) continue;
    const ctxCol = header.findIndex((h) => /上下文/i.test(h ?? ""));
    const maxOutCol = header.findIndex((h) => /最大输出|max_tokens/i.test(h ?? ""));
    const inputCol = header.findIndex((h) => /^输入$|输入模态/i.test(h ?? ""));
    const maxImgCol = header.findIndex((h) => /最大图片数|最大像素/i.test(h ?? ""));
    const thinkCol = header.findIndex((h) => /思考模式/i.test(h ?? ""));
    const toolsCol = header.findIndex((h) => /内置工具/i.test(h ?? ""));
    if (ctxCol < 0 && maxOutCol < 0 && inputCol < 0 && thinkCol < 0 && toolsCol < 0) continue;

    for (let i = 1; i < grid.length; i += 1) {
      const cells = grid[i];
      if (cells.length <= modelCol) continue;
      const rawModelCell = cells[modelCol] ?? "";
      const matchedIds = [];
      for (const m of rawModelCell.matchAll(/\b([a-z][a-z0-9]*(?:[./\-][a-z0-9]+)+)\b/gi)) {
        const candidate = m[1].toLowerCase();
        // 跳过纯版本字样（如 v4.1），避免把中文标题里的版本前缀当模型 ID。
        if (/^v\d+(?:\.\d+)*$/i.test(candidate)) continue;
        matchedIds.push(candidate);
      }
      if (matchedIds.length === 0) continue;

      const patch = {};
      if (ctxCol >= 0 && cells[ctxCol]) {
        const ctx = parseTokenCount(cells[ctxCol], { min: 4096 });
        if (ctx) patch.contextWindow = ctx;
      }
      if (maxOutCol >= 0 && cells[maxOutCol]) {
        const maxOut = parseTokenCount(cells[maxOutCol], { min: 1024 });
        if (maxOut) patch.maxTokens = maxOut;
      }
      if (inputCol >= 0 && /图像|图片|视觉/i.test(cells[inputCol] ?? "")) {
        patch.supportsImage = true;
      } else if (maxImgCol >= 0 && /\d/.test(cells[maxImgCol] ?? "")) {
        patch.supportsImage = true;
      }
      if (thinkCol >= 0 && cells[thinkCol]) {
        if (/不支持/.test(cells[thinkCol])) patch.reasoning = false;
        else if (/支持/.test(cells[thinkCol])) patch.reasoning = true;
      }
      if (toolsCol >= 0 && cells[toolsCol]) {
        if (/不支持/.test(cells[toolsCol])) patch.supportsBuiltinTools = false;
        else if (/支持/.test(cells[toolsCol])) patch.supportsBuiltinTools = true;
      }
      if (Object.keys(patch).length === 0) continue;

      for (const fullId of matchedIds) {
        const shortId = fullId.includes("/") ? fullId.slice(fullId.lastIndexOf("/") + 1) : fullId;
        mergeDocSpec(exact, fullId, patch);
        if (shortId !== fullId) mergeDocSpec(exact, shortId, patch);
        const baseKey = baseModelKey(shortId);
        if (baseKey) mergeDocSpec(byBase, baseKey, patch);
      }
    }
  }

  // 2) 解析模型总览页卡片（help.aliyun.com/zh/model-studio/models），按单个卡片作用域解析防跨卡错配
  const cardCats = new Map();
  for (const card of text.matchAll(/<a\b[^>]*adoc-help-center-card[^>]*>([\s\S]*?)<\/a>/gi)) {
    const inner = card[1];
    const titleMatch = /<strong[^>]*adoc-help-center-card-title[^>]*>([\s\S]*?)<\/strong>/i.exec(inner);
    const bodyMatch = /adoc-help-center-card-body[^>]*>([\s\S]*?)<\/div>/i.exec(inner);
    if (!titleMatch || !bodyMatch) continue;
    const rawId = cleanCell(titleMatch[1]).toLowerCase();
    const desc = cleanCell(bodyMatch[1]);
    if (!rawId || !desc) continue;
    const shortId = rawId.includes("/") ? rawId.slice(rawId.lastIndexOf("/") + 1) : rawId;
    for (const k of shortId === rawId ? [rawId] : [rawId, shortId]) {
      const list = cardCats.get(k) ?? [];
      list.push(desc);
      cardCats.set(k, list);
    }
  }
  for (const [id, cats] of cardCats.entries()) {
    const joined = cats.join(" ");
    if (/视觉理解|全模态/.test(joined)) {
      mergeDocSpec(exact, id, { supportsImage: true });
      const baseKey = baseModelKey(id);
      if (baseKey) mergeDocSpec(byBase, baseKey, { supportsImage: true });
    }
    const hasNonChat = cats.some((c) => NON_CHAT_CARD_RE.test(c));
    const hasChat = cats.some((c) => CHAT_CARD_RE.test(c));
    if (hasNonChat && !hasChat) nonChatIds.add(id);
  }

  return { exact, byBase, nonChatIds };
}

function mergeDocInfoList(list) {
  const exact = new Map();
  const byBase = new Map();
  const nonChatIds = new Set();
  for (const info of list) {
    if (!info) continue;
    for (const [k, v] of info.exact ?? []) mergeDocSpec(exact, k, v);
    for (const [k, v] of info.byBase ?? []) mergeDocSpec(byBase, k, v);
    for (const id of info.nonChatIds ?? []) nonChatIds.add(id);
  }
  return { exact, byBase, nonChatIds };
}

function lookupDocSpec(docInfo, id) {
  if (!docInfo) return null;
  const lower = String(id ?? "").trim().toLowerCase();
  const shortId = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  const baseKey = baseModelKey(shortId);
  const exactSpec = docInfo.exact?.get(lower) ?? docInfo.exact?.get(shortId) ?? null;
  const baseSpec = baseKey ? docInfo.byBase?.get(baseKey) ?? null : null;
  if (!exactSpec && !baseSpec) return null;
  if (!exactSpec) return baseSpec;
  if (!baseSpec) return exactSpec;
  return {
    ...baseSpec,
    ...exactSpec,
    contextWindow: exactSpec.contextWindow ?? baseSpec.contextWindow,
    maxTokens: exactSpec.maxTokens ?? baseSpec.maxTokens,
    supportsImage: exactSpec.supportsImage === true || baseSpec.supportsImage === true ? true : undefined,
  };
}

/** 在已知模型（内置种子 + 上次缓存目录）中查找同系列基座/兄弟模型，供带日期新快照继承规格。 */
function findSiblingSpec(id, knownModels) {
  const key = baseModelKey(id);
  if (!key || !Array.isArray(knownModels) || knownModels.length === 0) return null;
  let fallback = null;
  for (const model of knownModels) {
    if (!model?.id || model.id === id) continue;
    if (baseModelKey(model.id) !== key) continue;
    // 跳过保守推断占位，避免把残缺规格传染给新快照
    if (String(model.capabilities ?? "").includes("保守推断")) continue;
    // 优先无日期基座模型（如 deepseek-v4.1-flash）
    if (model.id.toLowerCase() === key) return model;
    if (!fallback) fallback = model;
  }
  return fallback;
}

/** 出厂快照校验（与旧插件同规则；fingerprint 不校验）。 */
function validate(snapshot) {
  if (snapshot?.version !== 3 || snapshot.source !== "official-docs+verified-probes") {
    throw new Error("内置模型目录快照版本或来源不匹配");
  }
  const models = snapshot.models;
  if (!Array.isArray(models) || models.length < 2) throw new Error("内置模型目录至少需要两个模型");
  const seen = new Set();
  for (const model of models) {
    if (!model?.id || typeof model.id !== "string") throw new Error("模型条目缺少字符串 id");
    if (seen.has(model.id)) throw new Error(`模型目录存在重复 id：${model.id}`);
    seen.add(model.id);
    if (!Array.isArray(model.input) || !Array.isArray(model.harnessTools)) throw new Error(`模型 ${model.id} 的 input/harnessTools 必须是数组`);
    if (model.transport !== undefined && model.transport !== "chat") throw new Error(`模型 ${model.id} 的 transport 非法`);
    if (model.reasoning && !(Array.isArray(model.reasoningEfforts) && model.reasoningEfforts.includes(model.defaultReasoningEffort))) {
      throw new Error(`模型 ${model.id} 的 reasoningEfforts 必须包含 defaultReasoningEffort`);
    }
  }
  return snapshot;
}

const BASE = deepFreeze(withComputedNames(validate(builtin)));

/** 内置快照的 name 一律用共享规则现算（JSON 里的旧写法不再生效）。 */
function withComputedNames(snapshot) {
  return { ...snapshot, models: snapshot.models.map((model) => ({ ...model, name: displayName(model.id) })) };
}

/** 动态发现的新模型：按家族推断保守规格（宁可低估也不让请求被 400）。 */
function generateUnknown(id) {
  const family = familyOf(id);
  const brand = family.brand;
  const name = displayName(id);
  if (family.key === "glm") {
    // glm-5.3/5.4 实测服务端走 Chat Completions 且默认强制思考，未知 GLM 不给 none 档。
    return {
      id, name, brand, capabilities: "动态发现（规格为保守推断值）", reasoning: true,
      reasoningEfforts: ["low", "high", "max"], defaultReasoningEffort: "high",
      rejectedReasoningEfforts: ["none"], reasoningAliases: { minimal: "low", medium: "high", xhigh: "max" },
      input: ["text"], contextWindow: 1000000, maxTokens: 131072, harnessTools: [], transport: "chat",
    };
  }
  if (family.key === "deepseek") {
    // DeepSeek V4.1+ / V4-Flash / V5+ 原生为 1M 上下文；老 V4 Pro / 未知 V4 预览保持 163840 保守值。
    const isLongCtx = /^deepseek-v(?:4\.[1-9]|4-flash|[5-9]|\d{2})/i.test(id);
    return {
      id, name, brand, capabilities: "动态发现（规格为保守推断值）", reasoning: true,
      reasoningEfforts: ["none", "low", "high", "max"], defaultReasoningEffort: "high",
      reasoningAliases: { medium: "high", xhigh: "high" },
      input: ["text"],
      contextWindow: isLongCtx ? 1000000 : 163840,
      maxTokens: isLongCtx ? 384000 : 32768,
      harnessTools: [],
    };
  }
  if (family.key === "qwen") {
    return {
      id, name, brand, capabilities: "动态发现（规格为保守推断值）", reasoning: true,
      reasoningEfforts: ["none", "low", "medium", "xhigh"], defaultReasoningEffort: "xhigh",
      reasoningAliases: { high: "xhigh", max: "xhigh" },
      input: ["text"], contextWindow: 1000000, maxTokens: 65536, harnessTools: [...HARNESS_TOOL_TYPES],
    };
  }
  if (family.key === "kimi" || family.key === "minimax") {
    return {
      id, name, brand, capabilities: "动态发现（规格为保守推断值）", reasoning: true,
      reasoningEfforts: ["none", "low", "high", "max"], defaultReasoningEffort: "high",
      reasoningAliases: { medium: "high", xhigh: "high" },
      input: ["text"], contextWindow: 1000000, maxTokens: 65536, harnessTools: [],
    };
  }
  return {
    id, name, brand, capabilities: "动态发现（规格为保守推断值）", reasoning: true,
    reasoningEfforts: ["none", "low", "high", "max"], defaultReasoningEffort: "high",
    reasoningAliases: { medium: "high", xhigh: "high" },
    input: ["text"], contextWindow: 131072, maxTokens: 16384, harnessTools: [],
  };
}

function isNonChatModel(id, docInfo) {
  if (NON_CHAT_PATTERNS.some((pattern) => pattern.test(id))) return true;
  return Boolean(docInfo?.nonChatIds?.has(String(id).toLowerCase()));
}

function enrichKnownWithDoc(model, docSpec) {
  if (!docSpec) return model;
  let patched = model;
  if (Number.isFinite(docSpec.contextWindow) && docSpec.contextWindow > (model.contextWindow ?? 0)) {
    patched = { ...patched, contextWindow: docSpec.contextWindow };
  }
  const ctxLimit = Number.isFinite(patched.contextWindow) && patched.contextWindow > 0 ? patched.contextWindow : Infinity;
  if (Number.isFinite(docSpec.maxTokens) && docSpec.maxTokens > (patched.maxTokens ?? 0) && docSpec.maxTokens <= ctxLimit) {
    patched = { ...patched, maxTokens: docSpec.maxTokens };
  }
  if (docSpec.supportsImage === true && Array.isArray(patched.input) && !patched.input.includes("image")) {
    patched = { ...patched, input: [...patched.input, "image"] };
  }
  return patched;
}

function mergeModels(baseModels, liveIds, overrides, excludes, probeResults = new Map(), docInfo = null, cachedModels = []) {
  const baseById = new Map(baseModels.map((model) => [model.id, model]));
  const knownPool = [...baseModels, ...(Array.isArray(cachedModels) ? cachedModels : [])];
  const merged = [];
  const seen = new Set();
  const push = (model) => {
    if (!model?.id || seen.has(model.id) || isExcluded(excludes, model.id)) return;
    seen.add(model.id);
    // 展示名一律现算（与 ark 插件同一份 displayName 规则），内置 JSON 里的旧 name 不再生效。
    merged.push({ ...model, name: displayName(model.id) });
  };
  // 内置目录顺序优先（用户熟悉的排序），随后是动态发现的新模型。
  for (const model of baseModels) {
    if (liveIds === null || liveIds.includes(model.id)) {
      push(enrichKnownWithDoc(model, lookupDocSpec(docInfo, model.id)));
    }
  }
  for (const id of liveIds ?? []) {
    const base = baseById.get(id);
    if (base) {
      push(enrichKnownWithDoc(base, lookupDocSpec(docInfo, id)));
      continue;
    }
    if (isNonChatModel(id, docInfo)) continue;
    const docSpec = lookupDocSpec(docInfo, id);
    const sibling = findSiblingSpec(id, knownPool);
    const fallback = generateUnknown(id);
    const baseline = sibling
      ? {
          ...fallback,
          ...sibling,
          id,
          name: fallback.name,
          brand: fallback.brand,
          capabilities: "动态发现（同系继承）",
        }
      : fallback;
    const resolvedContextWindow = docSpec?.contextWindow ?? baseline.contextWindow;
    const resolvedHarnessTools = docSpec?.supportsBuiltinTools === false ? [] : baseline.harnessTools;
    const probed = probeResults.get(id);
    if (probed && !probed.incomplete) {
      // 用完整探测结果替代保守推断。incomplete（传输失败/中止）的探测值是探残的
      // 假精确值（实测 30s 预算把 maxTokens 探成 131072，真值 393216），必须走基线推断。
      // 上下文窗口优先取官方文档精确值，其次同系列基座模型继承值，最后家族默认值。
      const hasReasoning = probed.reasoningEfforts.some((e) => e !== "none");
      const filteredAliases = hasReasoning && baseline.reasoningAliases
        ? Object.fromEntries(
            Object.entries(baseline.reasoningAliases).filter(
              ([from, to]) => !probed.reasoningEfforts.includes(from) && probed.reasoningEfforts.includes(to),
            ),
          )
        : undefined;
      const docMaxTokens = docSpec?.maxTokens && docSpec.maxTokens <= resolvedContextWindow ? docSpec.maxTokens : 0;
      const resolvedMaxTokens = Math.min(resolvedContextWindow, Math.max(probed.maxTokens, docMaxTokens));
      push({
        id,
        name: baseline.name,
        brand: baseline.brand,
        capabilities: docSpec?.contextWindow ? "动态发现（能力已探测 + 官方文档）" : "动态发现（能力已探测）",
        reasoning: hasReasoning,
        reasoningEfforts: hasReasoning ? probed.reasoningEfforts : [],
        defaultReasoningEffort: hasReasoning ? probed.defaultReasoningEffort : undefined,
        ...(filteredAliases && Object.keys(filteredAliases).length > 0 ? { reasoningAliases: filteredAliases } : {}),
        input: probed.input,
        contextWindow: resolvedContextWindow,
        maxTokens: resolvedMaxTokens,
        harnessTools: resolvedHarnessTools,
        ...(baseline.transport ? { transport: baseline.transport } : {}),
      });
    } else if (probeResults.has(id)) {
      // 探测被打断或抛错（incomplete / null）：保留「保守推断」标记让面板能识别需重探，
      // 但上下文窗口/最大输出/视觉仍优先采用已确认的官方文档与同系值。
      const input = docSpec?.supportsImage === true && !baseline.input.includes("image")
        ? [...baseline.input, "image"]
        : baseline.input;
      const resolvedMaxTokens = docSpec?.maxTokens && docSpec.maxTokens <= resolvedContextWindow
        ? docSpec.maxTokens
        : baseline.maxTokens;
      push({
        ...baseline,
        capabilities: "动态发现（规格为保守推断值）",
        contextWindow: resolvedContextWindow,
        maxTokens: resolvedMaxTokens,
        input,
        harnessTools: resolvedHarnessTools,
      });
    } else {
      // 未参与 /responses 探测的新模型（如 GLM Chat 系）：用官方文档规格补齐上下文/输出/视觉/思考/内置工具。
      const input = docSpec?.supportsImage === true && !baseline.input.includes("image")
        ? [...baseline.input, "image"]
        : baseline.input;
      const resolvedMaxTokens = docSpec?.maxTokens && docSpec.maxTokens <= resolvedContextWindow
        ? docSpec.maxTokens
        : baseline.maxTokens;
      const reasoningOverride = docSpec?.reasoning === false
        ? {
            reasoning: false,
            reasoningEfforts: [],
            defaultReasoningEffort: undefined,
            rejectedReasoningEfforts: undefined,
            reasoningAliases: undefined,
          }
        : {};
      push({
        ...baseline,
        ...reasoningOverride,
        capabilities: docSpec ? "动态发现（官方文档）" : baseline.capabilities,
        contextWindow: resolvedContextWindow,
        maxTokens: resolvedMaxTokens,
        input,
        harnessTools: resolvedHarnessTools,
      });
    }
  }
  // config.models 手工固定/覆盖：按 id 替换或追加（可救活目录里没有的模型）。
  for (const override of overrides) {
    if (!override?.id || isExcluded(excludes, override.id)) continue;
    const at = merged.findIndex((model) => model.id === override.id);
    const patched = at >= 0 ? { ...merged[at], ...override } : override;
    if (at >= 0) merged[at] = patched; else { seen.add(override.id); merged.push(patched); }
  }
  // 分组 + 组内从新到旧（与 ark 插件同一份 sortModels 规则）。
  return sortModels(merged);
}

/**
 * 动态模型目录：
 *   启动快照 = 上次成功刷新落盘的动态快照（~/.dsh/.qwen-token-plan-catalog-cache.json）→ 兜底出厂种子
 *   运行时   = /compatible-mode/v1/models 实时清单 + 阿里云官方文档规格 + 同系继承 + 能力探测
 * 拉取失败（无 Key/断网）时静默保留上一份目录，绝不让插件失活。
 */
export class DynamicCatalog {
  #models;
  #cachedModels = [];
  #nonChatIds = new Set();
  #fetch;
  #modelsUrl;
  #ctx;
  #apiKeyEnv;
  #pluginName;
  #overrides;
  #excludes;
  #logger;
  #cacheFile;
  #docSources;
  #docCache = null;
  #docCacheAt = 0;
  #refreshing = null;
  #refreshOpts = null;
  #queuedRefresh = null;
  #activeRun = null;
  #lastRunStatus = null;
  #generation = 0;
  source = "builtin";
  syncedAt = null;
  lastError = null;

  constructor({
    ctx, modelsUrl, apiKeyEnv, pluginName, overrides = [], excludes = [],
    fetchImpl = globalThis.fetch, logger, cacheFile = null, docSources = [],
  }) {
    this.#ctx = ctx;
    this.#modelsUrl = modelsUrl;
    this.#apiKeyEnv = apiKeyEnv;
    this.#pluginName = pluginName;
    this.#overrides = overrides;
    this.#excludes = excludes;
    this.#fetch = fetchImpl;
    this.#logger = logger;
    this.#cacheFile = cacheFile ? String(cacheFile) : null;
    this.#docSources = Array.isArray(docSources) ? docSources.map(String).filter(Boolean) : [];

    const cached = loadCachedCatalog(this.#cacheFile);
    if (cached) {
      if (cached.probes) hydrateProbeCache(cached.probes);
      for (const id of cached.nonChatIds ?? []) this.#nonChatIds.add(id);
      const urlMatches = !cached.modelsUrl || !this.#modelsUrl || cached.modelsUrl === this.#modelsUrl;
      const filteredCached = urlMatches
        ? cached.models.filter((m) => !this.isNonChat(m.id))
        : [];
      if (filteredCached.length > 0) {
        this.#cachedModels = cached.models;
        this.source = "cache";
        this.syncedAt = cached.syncedAt;
        this.#models = deepFreeze(mergeModels(filteredCached, null, this.#overrides, this.#excludes));
      } else {
        this.#models = deepFreeze(mergeModels(BASE.models, null, this.#overrides, this.#excludes));
      }
    } else {
      this.#models = deepFreeze(mergeModels(BASE.models, null, this.#overrides, this.#excludes));
    }
  }

  snapshot() {
    return { version: 3, source: this.source, syncedAt: this.syncedAt, models: this.#models };
  }

  #beginRun() {
    const run = { progressCompleted: 0, progressTotal: 0, probeRequests: 0, outcome: null };
    this.#activeRun = run;
    return run;
  }

  #finishRun(run, succeeded) {
    if (this.#activeRun !== run) return;
    this.#lastRunStatus = {
      outcome: succeeded ? "completed" : "failed",
      progressCompleted: run.progressCompleted,
      progressTotal: run.progressTotal,
      probeRequests: run.probeRequests,
    };
    this.#activeRun = null;
  }

  /** 面板刷新状态：排队/探测中/完成、探测进度与真实探测请求次数。 */
  refreshStatus() {
    const queued = Boolean(this.#queuedRefresh);
    const active = this.#activeRun;
    const last = this.#lastRunStatus;
    const completed = active ? active.progressCompleted : (last?.progressCompleted ?? 0);
    const total = active ? active.progressTotal : (last?.progressTotal ?? 0);
    const state = queued ? "queued" : active ? "probing" : (last?.outcome ?? "idle");
    return {
      state,
      queued,
      probing: Boolean(active),
      completed: state === "completed",
      progress: progressSnapshot(completed, total),
      probeRequests: active ? active.probeRequests : (last?.probeRequests ?? 0),
    };
  }

  find(modelId) {
    return this.#models.find((model) => model.id === modelId);
  }

  /** 判断是否为非对话模型（静态规则 + 官方文档卡片持久化集合）。 */
  isNonChat(modelId) {
    const id = String(modelId ?? "").trim();
    if (!id) return false;
    return NON_CHAT_PATTERNS.some((p) => p.test(id)) || this.#nonChatIds.has(id.toLowerCase());
  }

  /** 站点自动判定后换 /models 地址（能力探测用的 /responses 由它派生，自动跟着走）。 */
  retarget(modelsUrl) {
    if (modelsUrl !== this.#modelsUrl) {
      this.#modelsUrl = modelsUrl;
      this.#generation += 1;
      this.#refreshing = null;
      this.#refreshOpts = null;
      if (this.#activeRun) this.#finishRun(this.#activeRun, false);
      if (this.#queuedRefresh) {
        const queued = this.#queuedRefresh;
        this.#queuedRefresh = null;
        queued.resolve(false);
      }
    }
  }

  /** 抓阿里云百炼官方文档规格（best-effort、带 6 小时内存缓存与 8s 独立超时，绝不阻塞或打断目录刷新）。 */
  async #fetchDocInfo(signal, { force = false } = {}) {
    if (this.#docSources.length === 0) return null;
    const now = Date.now();
    if (!force && this.#docCache && now - this.#docCacheAt < DOC_CACHE_TTL_MS) {
      return this.#docCache;
    }
    const docSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(DOC_FETCH_TIMEOUT_MS)])
      : AbortSignal.timeout(DOC_FETCH_TIMEOUT_MS);
    const settled = await Promise.allSettled(
      this.#docSources.map(async (url) => {
        const res = await this.#fetch(url, {
          headers: { "user-agent": "Mozilla/5.0 (compatible; dsh-qwen-token-plan-full)" },
          signal: docSignal,
        });
        if (!res.ok) {
          try { await res.body?.cancel?.(); } catch { /* best effort */ }
          return null;
        }
        const html = await readTextBounded(res, MAX_DOC_HTML_BYTES);
        return extractBailianDocSpecs(html);
      }),
    );
    const parsed = settled.filter((r) => r.status === "fulfilled" && r.value).map((r) => r.value);
    if (parsed.length === 0) return this.#docCache;
    const merged = mergeDocInfoList(parsed);
    if (merged.exact.size > 0 || merged.nonChatIds.size > 0) {
      this.#docCache = merged;
      this.#docCacheAt = Date.now();
    }
    return this.#docCache ?? merged;
  }

  /**
   * 拉取线上模型清单并合并；失败保留旧目录。
   * options.probeSignal：探测独立预算。每个新模型 11 次串行真实生成装不进 /models 的
   *   30s 预算（2026-11-18 实测：30s 探残 maxTokens=131072，180s 才探到真值 393216），
   *   缺省退回 signal，兼容只传 refresh(signal) 的旧调用。
   * options.reprobe：true = 先清探测与文档缓存再探（面板手动刷新），给上次被预算掐断的
   *   降级档案一个恢复入口——否则不完整探测虽不入缓存，完整探测的旧缓存也挡住重探。
   */
  refresh(signal, options = {}) {
    // 串行化（同 catalog-feed 的 #running 手法）：定时 tick 与面板刷新并发时复用
    // 在途 Promise；若并发进来带 reprobe/refreshDocs 的升级刷新，在当前刷新完成后排队补跑一次，
    // 绝不静默丢弃用户的重探/刷文档请求；若站点已 retarget（代际变化）则开启新一轮刷新。
    // signal / probeSignal 可传函数：超时预算只在真正出队执行时创建，排队等待不消耗预算；
    // 函数里仍组合 lifetime.signal，插件卸载时生命周期取消照样生效。
    const wantReprobe = options.reprobe === true;
    const wantRefreshDocs = options.refreshDocs === true;
    if (this.#refreshing) {
      const needsUpgrade = (wantReprobe && !this.#refreshOpts?.reprobe)
        || (wantRefreshDocs && !this.#refreshOpts?.refreshDocs && !this.#refreshOpts?.reprobe);
      if (!needsUpgrade) return this.#refreshing;
      if (!this.#queuedRefresh) {
        let resolveQueued;
        const promise = new Promise((r) => { resolveQueued = r; });
        this.#queuedRefresh = {
          reprobe: wantReprobe,
          refreshDocs: wantRefreshDocs,
          signal,
          probeSignal: options.probeSignal,
          promise,
          resolve: resolveQueued,
        };
      } else {
        if (wantReprobe) this.#queuedRefresh.reprobe = true;
        if (wantRefreshDocs) this.#queuedRefresh.refreshDocs = true;
        if (signal) this.#queuedRefresh.signal = signal;
        if (options.probeSignal) this.#queuedRefresh.probeSignal = options.probeSignal;
      }
      return this.#queuedRefresh.promise;
    }
    const gen = this.#generation;
    const run = this.#beginRun();
    this.#refreshOpts = { reprobe: wantReprobe, refreshDocs: wantRefreshDocs };
    const task = this.#refresh(signal, options, gen, run).finally(() => {
      if (this.#refreshing === task) {
        this.#refreshing = null;
        this.#refreshOpts = null;
        this.#finishRun(run, run.outcome === "completed");
        if (this.#queuedRefresh) {
          const queued = this.#queuedRefresh;
          this.#queuedRefresh = null;
          this.refresh(queued.signal, {
            reprobe: queued.reprobe,
            refreshDocs: queued.refreshDocs,
            probeSignal: queued.probeSignal,
          }).then(queued.resolve, () => queued.resolve(false));
        }
      }
    });
    this.#refreshing = task;
    return task;
  }

  async #refresh(signalSource, options, gen, run) {
    const signal = materializeAbortSignal(signalSource);
    const probeSignal = materializeAbortSignal(options.probeSignal) ?? signal;
    if (signal?.aborted) { this.lastError = "目录刷新已中止（超时或取消）"; return false; }
    const key = await tryResolveApiKey(this.#ctx, this.#apiKeyEnv, this.#pluginName);
    if (!key) { this.lastError = "missing-credential"; return false; }
    if (signal?.aborted) { this.lastError = "目录刷新已中止（超时或取消）"; return false; }
    try {
      const modelsUrl = this.#modelsUrl;
      const response = await this.#fetch(modelsUrl, {
        headers: { ...attributionHeaders(), Authorization: `Bearer ${key}` },
        signal,
      });
      if (!response.ok) {
        try { await response.body?.cancel?.(); } catch { /* best effort */ }
        this.lastError = `models HTTP ${response.status}`;
        return false;
      }
      const json = await response.json();
      signal?.throwIfAborted();
      if (gen !== this.#generation) return false;
      const ids = (json?.data ?? json?.models ?? [])
        .map((entry) => typeof entry === "string" ? entry : entry?.id)
        .filter((id) => typeof id === "string" && id.length > 0);
      if (ids.length === 0) { this.lastError = "models 列表为空"; return false; }

      // /models 返回有效非空列表后再清理探测与文档缓存，防止断网或上游报错时白白清掉旧缓存。
      if (options.reprobe === true) {
        clearProbeCache();
        this.#docCache = null;
        this.#docCacheAt = 0;
      } else if (options.refreshDocs === true) {
        this.#docCache = null;
        this.#docCacheAt = 0;
      }

      // —— 官方文档规格（零 token、best-effort，先于探测以同步剔除非对话模型）——
      const docInfo = await this.#fetchDocInfo(signal, { force: options.reprobe === true || options.refreshDocs === true }).catch(() => null);
      if (gen !== this.#generation) return false;
      if (docInfo?.nonChatIds) {
        for (const id of docInfo.nonChatIds) this.#nonChatIds.add(id);
      }

      // —— 动态能力探测：对线上有但内置目录没有的新对话模型，发最小请求探测真实能力 ——
      const baseIds = new Set(BASE.models.map((m) => m.id));
      // excludes、非对话模型（静态规则 + 官方文档卡片）与 GLM 家族（Chat Completions 路线）都不进 /responses 探测，
      // 避免向 /responses 探测新 GLM 模型被 400 拒掉后误判成非思考 Responses 模型。
      const newIds = ids.filter((id) =>
        !baseIds.has(id) && !isExcluded(this.#excludes, id)
        && !isNonChatModel(id, docInfo) && !this.isNonChat(id)
        && familyOf(id).key !== "glm");
      let probeResults = new Map();
      if (newIds.length > 0) {
        if (this.#activeRun === run) {
          run.progressTotal = newIds.length;
          run.progressCompleted = 0;
        }
        const endpoint = modelsUrl.replace(/\/models\/?$/, "/responses");
        const knownSpecs = new Map();
        for (const id of newIds) {
          const docSpec = lookupDocSpec(docInfo, id);
          if (docSpec) knownSpecs.set(id, docSpec);
        }
        this.#logger?.info?.(`发现 ${newIds.length} 个新模型，开始能力探测：${newIds.join(", ")}`);
        const countedFetch = async (url, init) => {
          if (this.#activeRun === run) run.probeRequests += 1;
          return this.#fetch(url, init);
        };
        probeResults = await probeNewModels(newIds, {
          endpoint, key, fetchImpl: countedFetch, signal: probeSignal, knownSpecs,
          onModelDone: () => { run.progressCompleted += 1; },
        });
      }
      if (gen !== this.#generation) return false;

      // 落盘与内部缓存保留未套 overrides/excludes 的原始合并结果，避免用户临时排除某模型后永久抹除快照里的该条目。
      const rawMerged = mergeModels(BASE.models, ids, [], [], probeResults, docInfo, this.#cachedModels);
      const merged = mergeModels(BASE.models, ids, this.#overrides, this.#excludes, probeResults, docInfo, this.#cachedModels);
      this.#models = deepFreeze(merged);
      this.#cachedModels = rawMerged;
      this.source = "live";
      this.syncedAt = new Date().toISOString();
      // 探残不等于刷新失败：/models 成功，目录该更新（incomplete 的模型已走基线推断），
      // 所以仍返回 true；但必须留可读痕迹供面板排查，不能像旧码一样 lastError=null 装作全绿。
      const incompleteIds = [...probeResults].filter(([, r]) => !r || r.incomplete).map(([id]) => id);
      this.lastError = incompleteIds.length > 0 ? `probe-incomplete: ${incompleteIds.join(", ")}` : null;

      saveCachedCatalog(this.#cacheFile, {
        version: 1,
        source: this.source,
        syncedAt: this.syncedAt,
        modelsUrl,
        models: rawMerged,
        nonChatIds: [...this.#nonChatIds],
        probes: exportProbeCache(),
      }, this.#logger);

      this.#logger?.info?.(
        `动态目录已刷新：${this.#models.length} 个对话模型（线上 ${ids.length} 个 id，探测 ${probeResults.size} 个新模型` +
        `${docInfo?.exact?.size ? `，文档规格 ${docInfo.exact.size} 条` : ""}` +
        `${incompleteIds.length > 0 ? `，${incompleteIds.length} 个探测不完整` : ""}）`,
      );
      if (this.#activeRun === run) run.outcome = "completed";
      return true;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      return false;
    }
  }
}

export { BASE as BUILTIN_CATALOG };

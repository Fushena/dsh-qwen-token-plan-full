import { attributionHeaders } from "@deepseek-ai/dsh-llm";
import builtin from "./builtin-catalog.json" with { type: "json" };
import { tryResolveApiKey } from "./apikey.js";
import { HARNESS_TOOL_TYPES } from "./harness.js";
import { displayName, sortModels, familyOf } from "./model-display.js";
import { probeNewModels, clearProbeCache } from "./capability-probe.js";

/** 非对话模型（生成/语音/embedding）：出现在 /v1/models 但不接 chat/responses 协议，排除出对话目录。 */
export const NON_CHAT_PATTERNS = [
  // wan 系列含 wanx（如 wanx2.1-t2i-turbo，x 不是数字，/^wan\d/ 会漏，2026-11-13 修复）。
  // /^wanx?\d/ 还要求 x 后紧跟数字，wanx-v1 这种带连字符的写法仍会漏（2026-11-18 实测），补 /^wanx-/。
  /^wanx?\d/i, /^wan-/, /^wanx-/i, /^qwen-image/i, /^qwen-audio/i, /^decision-model/i,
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
    // glm-5.3 实测服务端强制 enable_thinking:true，未知 GLM 一律不给 none 档。
    return {
      id, name, brand, capabilities: "动态发现（规格为保守推断值）", reasoning: true,
      reasoningEfforts: ["low", "high", "max"], defaultReasoningEffort: "high",
      rejectedReasoningEfforts: ["none"], reasoningAliases: { minimal: "low", medium: "high", xhigh: "max" },
      input: ["text"], contextWindow: 1000000, maxTokens: 16384, harnessTools: [], transport: "chat",
    };
  }
  if (family.key === "deepseek") {
    return {
      id, name, brand, capabilities: "动态发现（规格为保守推断值）", reasoning: true,
      reasoningEfforts: ["none", "low", "high", "max"], defaultReasoningEffort: "high",
      reasoningAliases: { medium: "high", xhigh: "high" },
      input: ["text"], contextWindow: 163840, maxTokens: 32768, harnessTools: [],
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
  return {
    id, name, brand, capabilities: "动态发现（规格为保守推断值）", reasoning: true,
    reasoningEfforts: ["none", "low", "high", "max"], defaultReasoningEffort: "high",
    reasoningAliases: { medium: "high", xhigh: "high" },
    input: ["text"], contextWindow: 131072, maxTokens: 16384, harnessTools: [],
  };
}

function mergeModels(baseModels, liveIds, overrides, excludes, probeResults = new Map()) {
  const baseById = new Map(baseModels.map((model) => [model.id, model]));
  const merged = [];
  const seen = new Set();
  const push = (model) => {
    if (!model?.id || seen.has(model.id) || isExcluded(excludes, model.id)) return;
    seen.add(model.id);
    // 展示名一律现算（与 ark 插件同一份 displayName 规则），内置 JSON 里的旧 name 不再生效。
    merged.push({ ...model, name: displayName(model.id) });
  };
  // 内置目录顺序优先（用户熟悉的排序），随后是动态发现的新模型。
  for (const model of baseModels) if (liveIds === null || liveIds.includes(model.id)) push(model);
  for (const id of liveIds ?? []) {
    if (NON_CHAT_PATTERNS.some((pattern) => pattern.test(id))) continue;
    const base = baseById.get(id);
    if (base) {
      push(base);
    } else {
      const probed = probeResults.get(id);
      if (probed && !probed.incomplete) {
        // 用完整探测结果替代保守推断。incomplete（传输失败/中止）的探测值是探残的
        // 假精确值（实测 30s 预算把 maxTokens 探成 131072，真值 393216），必须走保守推断。
        // 以家族保守规格为基底，只覆写探测到的能力字段，保留按家族区分的 transport /
        // contextWindow / harnessTools（避免非 Qwen 模型被硬塞 Qwen 专属内置工具和 1M 上下文）。
        const baseSpec = generateUnknown(id);
        const hasReasoning = probed.reasoningEfforts.some((e) => e !== "none");
        push({
          id,
          name: baseSpec.name,
          brand: baseSpec.brand,
          capabilities: "动态发现（能力已探测）",
          reasoning: hasReasoning,
          reasoningEfforts: hasReasoning ? probed.reasoningEfforts : [],
          defaultReasoningEffort: hasReasoning ? probed.defaultReasoningEffort : undefined,
          input: probed.input,
          contextWindow: baseSpec.contextWindow,
          maxTokens: probed.maxTokens,
          harnessTools: baseSpec.harnessTools,
          ...(baseSpec.transport ? { transport: baseSpec.transport } : {}),
        });
      } else {
        push(generateUnknown(id));
      }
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
 * 动态模型目录：出厂快照兜底 + 运行时拉取 /compatible-mode/v1/models 合并。
 * 拉取失败（无 Key/断网）时静默保留上一份目录，绝不让插件失活。
 */
export class DynamicCatalog {
  #models;
  #fetch;
  #modelsUrl;
  #ctx;
  #apiKeyEnv;
  #pluginName;
  #overrides;
  #excludes;
  #logger;
  #refreshing = null;
  #generation = 0;
  source = "builtin";
  syncedAt = null;
  lastError = null;

  constructor({ ctx, modelsUrl, apiKeyEnv, pluginName, overrides = [], excludes = [], fetchImpl = globalThis.fetch, logger }) {
    this.#ctx = ctx;
    this.#modelsUrl = modelsUrl;
    this.#apiKeyEnv = apiKeyEnv;
    this.#pluginName = pluginName;
    this.#overrides = overrides;
    this.#excludes = excludes;
    this.#fetch = fetchImpl;
    this.#logger = logger;
    this.#models = deepFreeze(mergeModels(BASE.models, null, this.#overrides, this.#excludes));
  }

  snapshot() {
    return { version: 3, source: this.source, syncedAt: this.syncedAt, models: this.#models };
  }

  find(modelId) {
    return this.#models.find((model) => model.id === modelId);
  }

  /** 站点自动判定后换 /models 地址（能力探测用的 /responses 由它派生，自动跟着走）。 */
  retarget(modelsUrl) {
    if (modelsUrl !== this.#modelsUrl) {
      this.#modelsUrl = modelsUrl;
      this.#generation += 1;
      this.#refreshing = null;
    }
  }

  /**
   * 拉取线上模型清单并合并；失败保留旧目录。
   * options.probeSignal：探测独立预算。每个新模型 11 次串行真实生成装不进 /models 的
   *   30s 预算（2026-11-18 实测：30s 探残 maxTokens=131072，180s 才探到真值 393216），
   *   缺省退回 signal，兼容只传 refresh(signal) 的旧调用。
   * options.reprobe：true = 先清探测缓存再探（面板手动刷新），给上次被预算掐断的
   *   降级档案一个恢复入口——否则不完整探测虽不入缓存，完整探测的旧缓存也挡住重探。
   */
  refresh(signal, options = {}) {
    // 串行化（同 catalog-feed 的 #running 手法）：定时 tick 与面板刷新并发时复用
    // 在途 Promise；若站点已 retarget（代际变化）则开启新一轮刷新。
    if (this.#refreshing) return this.#refreshing;
    const gen = this.#generation;
    const task = this.#refresh(signal, options, gen).finally(() => {
      if (this.#refreshing === task) this.#refreshing = null;
    });
    this.#refreshing = task;
    return task;
  }

  async #refresh(signal, options, gen) {
    if (options.reprobe === true) clearProbeCache();
    const key = await tryResolveApiKey(this.#ctx, this.#apiKeyEnv, this.#pluginName);
    if (!key) { this.lastError = "missing-credential"; return false; }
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

      // —— 动态能力探测：对线上有但内置目录没有的模型，发最小请求探测真实能力 ——
      const baseIds = new Set(BASE.models.map((m) => m.id));
      // excludes 与 GLM 家族（Chat Completions 路线，不接 /responses）都不进探测，
      // 避免向 /responses 探测新 GLM 模型被 400 拒掉后误判成非思考 Responses 模型。
      const newIds = ids.filter((id) =>
        !baseIds.has(id) && !isExcluded(this.#excludes, id)
        && !NON_CHAT_PATTERNS.some((p) => p.test(id))
        && familyOf(id).key !== "glm");
      let probeResults = new Map();
      if (newIds.length > 0) {
        const endpoint = modelsUrl.replace(/\/models\/?$/, "/responses");
        this.#logger?.info?.(`发现 ${newIds.length} 个新模型，开始能力探测：${newIds.join(", ")}`);
        probeResults = await probeNewModels(newIds, { endpoint, key, fetchImpl: this.#fetch, signal: options.probeSignal ?? signal });
      }
      if (gen !== this.#generation) return false;

      this.#models = deepFreeze(mergeModels(BASE.models, ids, this.#overrides, this.#excludes, probeResults));
      this.source = "live";
      this.syncedAt = new Date().toISOString();
      // 探残不等于刷新失败：/models 成功，目录该更新（incomplete 的模型已走保守推断），
      // 所以仍返回 true；但必须留可读痕迹供面板排查，不能像旧码一样 lastError=null 装作全绿。
      const incompleteIds = [...probeResults].filter(([, r]) => !r || r.incomplete).map(([id]) => id);
      this.lastError = incompleteIds.length > 0 ? `probe-incomplete: ${incompleteIds.join(", ")}` : null;
      this.#logger?.info?.(`动态目录已刷新：${this.#models.length} 个对话模型（线上 ${ids.length} 个 id，探测 ${probeResults.size} 个新模型${incompleteIds.length > 0 ? `，${incompleteIds.length} 个探测不完整` : ""}）`);
      return true;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      return false;
    }
  }
}

export { BASE as BUILTIN_CATALOG };

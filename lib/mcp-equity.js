/**
 * Harness 权益的 MCP 通道（2026-11-23）。
 *
 * 为什么需要这一层：Token Plan 专属 Key（sk-sp-）只用于**模型调用抵扣 Credits**，
 * 官方明确「不用于 Harness 服务」。所以插件原先那套「服务端内置工具 + 模型 API 生图」
 * 无论调用多少次，官方 Harness 权益余额都不会动（实测 7 项全满、Credits 却在涨）。
 * 真正消耗权益的唯一通道是：**用百炼按量付费 Key（sk- / sk-ws-）调 MCP 服务**。
 * 见 https://help.aliyun.com/zh/model-studio/token-plan-harness-benefits
 *
 * 本模块做三件事：
 *  1. 用宿主 `ctx.mcpManager.register` 把 7 个权益 MCP 服务挂进工具表（零新增依赖）；
 *  2. 按**真实权益余额**决定每项权益走 MCP 还是回落模型通道，耗尽即摘 MCP、
 *     让服务端内置工具重新声明（用户选择的「MCP 优先，耗尽自动回落」）；
 *  3. 通过 tools.guard 观察 MCP 工具调用并记账，让面板「剩余/总额」跟着真实扣减走。
 *
 * 记账口径：tools.guard 在派发前运行，拿不到成功与否，所以是**乐观计数**（调用即计）。
 * 官方余额每 tierRefreshHours 回源一次，setEquities 会把本地增量重新对齐，
 * 因此失败调用造成的偏差最多存在一个刷新周期（与既有内置工具计数口径一致）。
 */

import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { HARNESS_TOOL_TYPES } from "./harness.js";

/**
 * MCP 服务基址。默认百炼 DashScope —— 官方 Harness 权益文档给的就是这个域名
 * （示例 `https://dashscope.aliyuncs.com/api/v1/mcps/EnhancedSearch/mcp`）。
 * 千问 One Key 域名保留为可选：实测两域名对同一服务名返回一致。
 */
export const MCP_HOSTS = Object.freeze({
  cn: "https://dashscope.aliyuncs.com",
  dashscope: "https://dashscope.aliyuncs.com",
  qianwen: "https://maas.qianwenaiapi.com",
});

/**
 * 七项权益 ↔ MCP 服务名 ↔ 该服务覆盖的内置工具类型。
 *
 * service 是 URL 里的真实服务名（<host>/api/v1/mcps/<service>/mcp）。
 * **这些名字 2026-11-23 用真实 sk-ws- Key 逐个探测确认**，不是照商店标题猜的：
 * 猜错的名字服务端一律回 404「MCP服务不存在」，而「未开通该MCP或非可用开通状态」
 * 才表示名字对但账号没开通——两者必须分清，否则会把命名错误误判成权限问题。
 * 命名规律是「输入 Generate 输出」：TextGenerateImage / TextGenerateSpeech /
 * SpeechGenerateText / VideoGenerate；搜索与抓取则是 EnhancedSearch / VerticalSearch / WebFetch。
 *
 * 注意 search_pro 与 vertical_search 是**两个独立服务**（各有独立额度），
 * 不能像早先那样共用一个 EnhancedSearch —— 那样垂类搜索永远扣不到自己的额度。
 */
export const EQUITY_MCP_SERVICES = Object.freeze([
  { key: "search_pro", service: "EnhancedSearch", builtins: ["web_search"] },
  { key: "vertical_search", service: "VerticalSearch", builtins: ["web_search_image", "image_search"] },
  { key: "webfetch", service: "WebFetch", builtins: ["web_extractor"] },
  { key: "code_interpreter", service: "CodeInterpreter", builtins: ["code_interpreter"] },
  { key: "tts", service: "TextGenerateSpeech", builtins: [] },
  { key: "asr", service: "SpeechGenerateText", builtins: [] },
  { key: "image_generation", service: "TextGenerateImage", builtins: [] },
]);

/** 视频生成没有独立权益实例（按 Credits 计），单独一项、不参与权益门控。 */
export const VIDEO_MCP_SERVICE = Object.freeze({ service: "VideoGenerate", key: null });

/** 工具名前缀：mcp__<serverName>__<rawName>（与 dsh-mcp-client 一致）。 */
export function mcpToolPrefix(serverName) {
  return `mcp__${serverName}__`;
}

/** DSH 0.3 on-demand MCP 的元加载工具名（仅用于向当前会话按需注入 schema，不消耗上游额度）。 */
export const MCP_LOADER_RAW_NAME = "load_tools";

export function isMcpLoaderTool(toolName, serverName) {
  return String(toolName ?? "") === `${mcpToolPrefix(serverName)}${MCP_LOADER_RAW_NAME}`;
}

/** 解析 McpToolLoader.catalog() 渲染的 `- <rawName>: <summary>` 目录项。 */
function parseOnDemandCatalog(text) {
  const out = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m = /^\s*-\s+([A-Za-z0-9_.\-]+)(?::\s*(.*))?$/.exec(line);
    if (m) out.push({ name: m[1], description: (m[2] ?? "").trim(), inputSchema: {} });
  }
  return out;
}

/** 由工具名反查它属于哪个 MCP 服务；不属于任何已注册服务时返回 undefined。 */
export function serverOfToolName(name, serverNames) {
  const text = String(name ?? "");
  if (!text.startsWith("mcp__")) return undefined;
  const rest = text.slice("mcp__".length);
  const cut = rest.indexOf("__");
  if (cut <= 0) return undefined;
  const server = rest.slice(0, cut);
  return serverNames.includes(server) ? server : undefined;
}

/**
 * 该服务覆盖哪些权益。目前七项一一对应，但保留数组返回：
 * 上游若把多项权益并进一个服务，这里不用改调用方。
 */
export function equityKeysOfService(service) {
  return EQUITY_MCP_SERVICES.filter((item) => item.service === service).map((item) => item.key);
}

/**
 * 一次 MCP 派发该记多少「量」（Q5，2026-11-25）。
 *
 * 为什么不能一律记 1：七项权益的计量单位不同（gateway.js ENTITLEMENT_QUOTAS）——
 * tts 按**字符**、asr 按**秒**、生图按**张**，其余按次。模型直调
 * mcp__TextGenerateSpeech__bailian_tts 合成 2 万字符却只记 1，本地余额就系统性高估，
 * 权益其实已耗尽却仍判有余量 → 超出部分走套餐外 88 折后付费（真花钱）。
 *
 * 口径：guard 在派发前运行，只能读入参（exec.arguments 是宿主快照，见
 * dsh-tools/lib/pipeline.js createExecution）。所以按入参能确定的量记账：
 *  - tts：文本长度（与 media-tools 自家工具同一口径，上游按输入字符计费）；
 *  - image_generation：n 张（缺省 1，越界收敛到上游 1-4，不拿脏值放大记账）；
 *  - 其余按次；asr 的秒数只有上游知道（入参只有音频 URL），派发前先记 1 秒占位，
 *    真实时长在 tools/result 里按音频字节数校正（见 registerEquityMcp 的结果观察器）。
 */
const TTS_TEXT_KEYS = Object.freeze(["text", "input", "content", "prompt", "sentence"]);
const IMAGE_COUNT_KEYS = Object.freeze(["n", "count", "num_images", "image_count", "batch_size"]);

export function equityUnitsForDispatch(key, args) {
  const input = args && typeof args === "object" ? args : {};
  if (key === "tts") {
    for (const field of TTS_TEXT_KEYS) {
      if (typeof input[field] === "string" && input[field].length > 0) {
        return input[field].length;
      }
    }
    return 1;
  }
  if (key === "image_generation") {
    for (const field of IMAGE_COUNT_KEYS) {
      if (input[field] === undefined || input[field] === null) continue;
      const n = Number(input[field]);
      if (Number.isFinite(n) && n > 0) return Math.min(4, Math.max(1, Math.trunc(n)));
    }
    return 1;
  }
  return 1;
}

/**
 * asr 派发时的占位秒数。真实时长只有上游知道（入参只有音频 URL），
 * 先记 1 秒，等 tools/result 回来再补差额（见 asrSecondsFromResult / 结果观察器）。
 */
const ASR_PLACEHOLDER_SECONDS = 1;

/** 中文口语语速约 4 字/秒（240 字/分钟）；宁可略微高估，也不要让余额虚高。 */
const ASR_CHARS_PER_SECOND = 4;

/**
 * 从一次 asr 结果里取真实秒数（Q5，2026-11-25）。
 *
 * 为什么需要它：asr 权益按**秒**计（18000 秒 = 5 小时），而 guard 在派发前只拿得到
 * 音频 URL，记 1 秒占位。若永远停在 1 秒，5 小时额度在本地永远用不完 —— 上游其实早已
 * 扣完并开始按量付费（真花钱）。
 *
 * 口径（按可靠性排序，拿不到就返回 null = 保持占位、不猜数）：
 *  1. 上游明确时长：duration/duration_seconds/seconds（秒）、duration_ms（毫秒）、
 *     paraformer 句末 end_time（毫秒，取最大值即音频长度）；
 *  2. 转写文本量估算：results/sentences[].text/text 的字符数 ÷ 4 字每秒。
 *     实测（2026-11-25 本会话实调）百炼 MCP asr 只回 { request_id, results:[文本] }，
 *     没有时长字段，所以这条是常态路径；估值向上取整。
 */
export function asrSecondsFromResult(value) {
  let explicit = 0;
  let chars = 0;
  const seen = new Set();
  const SECONDS_KEY = /^(duration|duration_seconds|seconds|audio_duration)$/i;
  const MILLIS_KEY = /^(duration_ms|duration_millis|end_time|endTime)$/i;
  // 区分容器键（results/sentences/transcripts）与叶子文本键（transcript/sentence/text）：
  // 容器直接包含字符串数组（如 results: ["中文文本"]）时计数，但进入容器内对象时重置为 "none"，
  // 防止同级元数据字段（request_id/speaker_id/status）被误计入转写字数。
  const CONTAINER_KEY = /^(results|sentences|transcripts)$/i;
  const LEAF_TEXT_KEY = /^(transcript|sentence|text)$/i;
  const walk = (node, depth = 0, mode = "none", isBlockType = false) => {
    if (depth > 8 || node == null) return;
    if (typeof node === "string") {
      const trimmed = node.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        // 解开 JSON 后按**字段名**重新判定是不是转写正文：宿主把上游 JSON 整段塞在
        // content[].text 里，若沿用外层 mode，request_id 也会被当语音内容计数。
        try { walk(JSON.parse(trimmed), depth + 1, "none"); return; } catch { /* 不是 JSON：当文本 */ }
      }
      if ((mode === "leaf" || mode === "container") && !isBlockType) chars += trimmed.length;
      return;
    }
    if (Array.isArray(node)) { for (const item of node) walk(item, depth + 1, mode); return; }
    if (typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);
    for (const [key, item] of Object.entries(node)) {
      const n = Number(item);
      if (Number.isFinite(n) && n > 0) {
        if (SECONDS_KEY.test(key)) explicit = Math.max(explicit, n);
        else if (MILLIS_KEY.test(key)) explicit = Math.max(explicit, n / 1000);
      }
      // type:"text" 的值是宿主内容块的**类型标签**（4 个字符），不是转写正文；
      // 正文在它的兄弟 text 字段里。对象内字段只按当前键名判定，绝不把父级容器态透传给元数据键。
      const nextMode = LEAF_TEXT_KEY.test(key) ? "leaf" : CONTAINER_KEY.test(key) ? "container" : "none";
      walk(item, depth + 1, nextMode, key === "type");
    }
  };
  walk(value?.structuredContent);
  // structuredContent 已有有效时长或转写文本时不再重复扫 content（避免 MCP 双载荷 2× 计费）。
  if (explicit === 0 && chars === 0) walk(value?.content);
  if (explicit > 0) return Math.ceil(explicit);
  if (chars > 0) return Math.ceil(chars / ASR_CHARS_PER_SECOND);
  return null;
}

/** 归一化配置：auto（有 key 就挂）/ off（完全不挂）/ 显式服务名列表。 */
export function normalizeMcpMode(value) {
  if (value === false || value === "off" || value === "none") return { mode: "off" };
  if (value == null || value === "" || value === "auto" || value === true) return { mode: "auto" };
  const raw = Array.isArray(value) ? value : String(value).split(",");
  const known = new Set([...EQUITY_MCP_SERVICES.map((item) => item.service), VIDEO_MCP_SERVICE.service]);
  const services = [...new Set(raw.map((item) => String(item).trim()).filter((item) => known.has(item)))];
  return services.length === 0 ? { mode: "off" } : { mode: "list", services };
}

/**
 * 权益余额 → 该服务此刻是否应该挂着。
 *
 * 规则（用户 2026-11-23 选定「MCP 优先，额度耗尽自动回落模型 API」）：
 *  - 余额未知（网关兜底、无官方快照）：挂着，先让它试；真实 401 由 MCP 状态暴露。
 *  - 余额 > 0：挂着（走权益，不花 Credits）。
 *  - 余额 = 0：摘掉，内置工具/模型 API 重新可用（回落花 Credits，面板会标注来源）。
 */
export function shouldMountService(service, equityStates, serviceQuotaStates) {
  const keys = equityKeysOfService(service);
  if (keys.length === 0) return true; // 视频：无权益实例，恒挂
  return keys.some((key) => {
    const svc = serviceQuotaStates?.[key];
    if (svc && Number.isFinite(svc.remaining) && svc.remaining > 0) return true;
    const state = equityStates?.[key];
    if (!state || !Number.isFinite(state.remaining)) return true;
    return state.remaining > 0;
  });
}

/**
 * 本次请求**不该**声明的服务端内置工具：其能力已由挂着的 MCP 服务提供。
 *
 * 为什么必须摘：内置工具与 MCP 工具同时在场时，模型会优先用内置工具（服务端执行、
 * 走模型 API 扣 Credits），权益永远不动 —— 正是本次要修的错位。
 */
export function suppressedBuiltins(mountedServices) {
  const mounted = new Set(mountedServices ?? []);
  const out = new Set();
  for (const item of EQUITY_MCP_SERVICES) {
    if (!mounted.has(item.service)) continue;
    for (const type of item.builtins) out.add(type);
  }
  return HARNESS_TOOL_TYPES.filter((type) => out.has(type));
}

/**
 * 注册并维护权益 MCP 服务。
 *
 * @param ctx - 插件上下文（需要 mcpManager / tools；缺任一则整体降级为不挂载）
 * @param options - { apiKeyEnv, host, mode, budget, logger, pluginName, keyPresent?, includeVideo? }
 * @returns { dispose, refresh, rearm, callTool, mountedServices, readyServices, usesEquity, status }
 *   refresh 供权益回源后重算挂/摘；rearm 供 Key 落盘后补挂；usesEquity 供生图工具选通道。
 */
export function registerEquityMcp(ctx, options = {}) {
  const {
    host = MCP_HOSTS.cn,
    budget, logger, pluginName = "dsh-qwen-token-plan-full",
    // 视频没有独立权益实例（一律按 Credits 计），挂它只会与 qwen_generate_video
    // 重复暴露同一能力、白占工具位。要挂就在 mcpEquity 里显式列 VideoGenerate。
    includeVideo = false,
    // Provider 隔离名单：宿主把 MCP 工具全局注册，其他线路仍可能看到 schema。
    // tools.guard 通过真实 SessionId 定位线路，拒绝跨线路/未知线路执行且不记账。
    allowedProviders = null,
    providerOfExec = null,
    // DSH 0.3 原生按需加载：默认 on-demand，只在会话实际需要时由 load_tools 加载具体工具 schema，
    // 避免 7 个百炼 MCP 服务的全部参数 schema 在每轮对话（含非千问线路）反复消耗数千 Token。
    // DSH 0.2.x 不支持该字段时 mount() 自动回退为不带 toolLoading 的兼容注册。
    toolLoading = "on-demand",
  } = options;
  const resolvedToolLoading = toolLoading === "eager" ? "eager" : "on-demand";
  const rawApiKeyEnv = String(options.apiKeyEnv ?? "BAILIAN_PAYG_API_KEY").trim();
  const validApiKeyEnv = /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawApiKeyEnv);
  const apiKeyEnv = validApiKeyEnv ? rawApiKeyEnv : "BAILIAN_PAYG_API_KEY";
  if (rawApiKeyEnv && !validApiKeyEnv) {
    logger?.warn?.(`${pluginName}: 配置的 bailianApiKeyEnv 非法，已回退默认 BAILIAN_PAYG_API_KEY`);
  }
  const allowedSet = allowedProviders instanceof Set
    ? allowedProviders
    : Array.isArray(allowedProviders) && allowedProviders.length > 0
      ? new Set(allowedProviders.map(String))
      : null;
  const mode = normalizeMcpMode(options.mode);
  const nowFn = typeof options.now === "function" ? options.now : () => Date.now();
  // manager 与 tools 均**动态解析**，不在 apply 时抓一次就定死：宿主的 mcp-manager / tools
  // 可能是独立插件，冷启动时可能比本插件晚就绪。
  const resolveManager = () => {
    try {
      const hit = ctx.get?.("mcpManager");
      return hit && typeof hit.register === "function" ? hit : null;
    } catch {
      return null;
    }
  };
  const resolveTools = () => {
    try {
      return ctx.get?.("tools") ?? ctx?.tools ?? null;
    } catch {
      return null;
    }
  };
  let manager = resolveManager();

  const noop = {
    dispose: () => {}, refresh: () => {}, rearm: async () => {}, mountedServices: () => [],
    readyServices: () => [], usesEquity: () => false,
    callTool: async () => { throw new Error("Harness 权益 MCP 通道未启用"); },
    status: () => ({ enabled: false, reason: "off", servers: [] }),
  };
  if (mode.mode === "off") return noop;
  // 没 manager 不在此处 return：先按「待宿主就绪」建立状态，等它出现再挂（见下方轮询）。
  if (!manager) {
    logger?.warn?.(`${pluginName}: 宿主 mcpManager 尚未就绪，Harness 权益 MCP 通道待其出现后自动挂载（当前生图/搜索走模型 API 扣 Credits）`);
  }

  const wanted = mode.mode === "list"
    ? mode.services
    : [...new Set(EQUITY_MCP_SERVICES.map((item) => item.service))];
  if (includeVideo && mode.mode !== "list") wanted.push(VIDEO_MCP_SERVICE.service);

  // 没有按量付费 Key 就**一个服务都不挂**：挂了也是 401，只会给模型塞一堆用不了的
  // 工具、给日志刷错误。Key 是用户后补的，所以用 credentials/reference-updated 补挂。
  let keyPresent = options.keyPresent === true;
  let rearmSeq = 0;
  const probeKey = async () => {
    try {
      const hit = await ctx.get?.("credentials")?.resolve?.(credentialRef(apiKeyEnv));
      const raw = hit?.value ?? process.env[apiKeyEnv];
      return typeof raw === "string" && raw.trim() !== "";
    } catch {
      return typeof process.env[apiKeyEnv] === "string" && process.env[apiKeyEnv].trim() !== "";
    }
  };

  /** name → disposer；只保留此刻真正挂着的。 */
  const mounted = new Map();
  /** name → 最近一次状态（供面板与排障）。 */
  const states = new Map();
  /** name → { tool: 原名, at: 时间戳 }；调用过一次就记住上游真实工具名。 */
  const observed = new Map();
  let disposed = false;

  /** 挂载状态以宿主为准：manager.list() 的 status 带 connected/waiting-credentials/failed；异常返回 "error" 避免误当已连通。 */
  const hostStatusOf = (service) => {
    if (!manager || typeof manager.list !== "function") return undefined;
    try {
      const rows = manager.list() ?? [];
      const hit = rows.find((row) => row?.name === service);
      return hit?.status?.state ?? undefined;
    } catch {
      return "error";
    }
  };

  const equityStates = () => {
    const out = {};
    for (const item of EQUITY_MCP_SERVICES) {
      try { out[item.key] = budget?.equityState?.(item.key); } catch { out[item.key] = undefined; }
    }
    return out;
  };

  const serviceQuotaStates = () => {
    const out = {};
    for (const item of EQUITY_MCP_SERVICES) {
      try { out[item.key] = budget?.serviceQuotaState?.(item.key); } catch { out[item.key] = undefined; }
    }
    return out;
  };

  let baseHost = MCP_HOSTS.cn;
  try {
    const rawHost = String(host || MCP_HOSTS.cn).trim().replace(/\/+$/, "");
    const parsed = new URL(rawHost);
    if (parsed.protocol === "https:" && !parsed.username && !parsed.password && parsed.hostname) {
      baseHost = rawHost;
    } else {
      logger?.warn?.(`${pluginName}: 配置的 mcpHost 必须为无凭据的 https 地址，已回退默认百炼地址`);
    }
  } catch {
    logger?.warn?.(`${pluginName}: 配置的 mcpHost 无法解析，已回退默认百炼地址`);
  }
  const entryFor = (service, includeToolLoading = true) => ({
    transport: "streamable-http",
    url: `${baseHost}/api/v1/mcps/${service}/mcp`,
    // 模板交给宿主展开（manager.toClientConfig 固定 expandTemplates:true），
    // 明文 Key 不进配置、不进日志。
    headers: { Authorization: `Bearer \${credential:${apiKeyEnv}}` },
    toolCallTimeoutMs: service === VIDEO_MCP_SERVICE.service ? 120_000 : 60_000,
    startupTimeoutMs: 30_000,
    reconnect: { enabled: true, maxAttempts: 10 },
    ...(includeToolLoading && resolvedToolLoading === "on-demand"
      ? { toolLoading: "on-demand", catalogDescriptionMaxLength: 120 }
      : {}),
  });

  const mount = (service) => {
    if (mounted.has(service)) return;
    if (!manager) return; // 宿主还没就绪：留给下一次 rearm，不记成挂载失败。
    try {
      let dispose;
      let effectiveLoading = resolvedToolLoading;
      try {
        dispose = manager.register(service, entryFor(service, true));
      } catch (firstError) {
        // DSH 0.2.x 的 mcp-manager 不认识 toolLoading / catalogDescriptionMaxLength：回退兼容注册。
        if (resolvedToolLoading !== "on-demand") throw firstError;
        effectiveLoading = "eager";
        dispose = manager.register(service, entryFor(service, false));
      }
      mounted.set(service, dispose);
      states.set(service, { mounted: true, toolLoading: effectiveLoading });
      logger?.info?.(`${pluginName}: Harness 权益 MCP 已挂载 ${service}（${effectiveLoading}，消耗权益、不花 Credits）`);
    } catch (error) {
      states.set(service, { mounted: false, error: String(error?.message ?? error) });
      logger?.warn?.(`${pluginName}: MCP 服务 ${service} 挂载失败：${String(error?.message ?? error)}`);
    }
  };

  /** 各 MCP 服务在途调用计数（跨 tools.guard 与 callTool）：在途 > 0 时延迟摘除，避免掐断并发已扣额度的调用。 */
  const inflightByService = new Map();
  const bumpInflight = (service, delta) => {
    const next = (inflightByService.get(service) ?? 0) + delta;
    if (next <= 0) inflightByService.delete(service);
    else inflightByService.set(service, next);
  };
  /** 跨 tools.guard 与 media-tools 共享的在途权益预留额度。 */
  const reservedUnits = new Map();
  const reserve = (key, units) => {
    const n = Number.isFinite(units) && units > 0 ? units : 0;
    if (!key || n <= 0) return;
    reservedUnits.set(key, (reservedUnits.get(key) ?? 0) + n);
  };
  const release = (key, units) => {
    const n = Number.isFinite(units) && units > 0 ? units : 0;
    if (!key || n <= 0) return;
    const next = Math.max(0, (reservedUnits.get(key) ?? 0) - n);
    if (next === 0) reservedUnits.delete(key);
    else reservedUnits.set(key, next);
  };
  const reservedOf = (key) => reservedUnits.get(key) ?? 0;

  const serviceCallTimeoutMs = (service) => (service === VIDEO_MCP_SERVICE.service ? 120_000 : 60_000);

  /** callId → { placed, at }；补记后删除，宿主重复投递不会二次扣账；超时未回传自动回收防泄漏。 */
  const pendingAsr = new Map();
  /** callId → { server, at }，供 tools/result 完成后触发耗尽摘除；超时未回传自动回收防摘除死锁。 */
  const pendingCalls = new Map();

  const reapStalePending = () => {
    const now = nowFn();
    for (const [id, entry] of pendingCalls.entries()) {
      const ttl = serviceCallTimeoutMs(entry.server) + 60_000;
      if (now - entry.at > ttl) {
        pendingCalls.delete(id);
        bumpInflight(entry.server, -1);
      }
    }
    for (const [id, entry] of pendingAsr.entries()) {
      const ttl = 60_000 + 60_000;
      if (now - entry.at > ttl) {
        pendingAsr.delete(id);
      }
    }
  };

  const unmount = (service, why, { force = false } = {}) => {
    const dispose = mounted.get(service);
    if (!dispose) return;
    if (!force) {
      reapStalePending();
      if ((inflightByService.get(service) ?? 0) > 0) return;
    }
    mounted.delete(service);
    states.set(service, { mounted: false, reason: why });
    try { dispose(); } catch (error) { logger?.warn?.(`${pluginName}: 摘除 ${service} 失败：${String(error)}`); }
    logger?.info?.(`${pluginName}: ${service} 已摘除（${why}）——该能力回落到模型通道，开始消耗 Credits`);
  };

  /** 按当前权益余额（含第一层服务自带额度）+ Key 是否就位重算挂/摘。幂等，可在每次权益回源后调用。 */
  const refresh = () => {
    if (disposed) return;
    ensureToolsGuard();
    reapStalePending();
    if (!keyPresent) {
      for (const service of wanted) unmount(service, `未配置百炼按量付费 Key（${apiKeyEnv}）`, { force: true });
      return;
    }
    const statesNow = equityStates();
    const serviceNow = serviceQuotaStates();
    for (const service of wanted) {
      if (shouldMountService(service, statesNow, serviceNow)) mount(service);
      else unmount(service, "权益额度已耗尽");
    }
  };

  /** Key 后补时补挂：先软探测，再重算；rearmSeq 守卫防止并发旧探测覆盖最新状态。 */
  const rearm = async () => {
    if (disposed) return;
    const seq = ++rearmSeq;
    // 每次重算都重解析 manager 与 tools：冷启动时它们可能刚刚就绪。
    manager = resolveManager();
    ensureToolsGuard();
    const had = keyPresent;
    const found = await probeKey();
    if (disposed || seq !== rearmSeq) return;
    keyPresent = found;
    if (!had && keyPresent && manager) logger?.info?.(`${pluginName}: 检测到 ${apiKeyEnv} 已配置，挂载 Harness 权益 MCP 通道`);
    refresh();
  };

  // 记账 + 防超额拦截（Q-H7）：
  // 派发前先按「第一层服务自带额度 + 第二层套餐权益」校验合计免费余量；
  // 任一关联权益已知余额且 freeCapacity <= 0 或 units > freeCapacity → 直接返回拒绝对象拦截，
  // 防止同轮并行派发或单次大文本 TTS 穿透到按量付费（sk- Key 真花钱）。
  // asr 的秒数派发时不可知 → 记下 callId，等 tools/result 回来补差额（Q5）。
  // 同时记录所有在途权益 MCP 调用的 callId → { server, at }，待 tools/result 完成后若对应权益
  // 已耗尽立即 refresh() 摘除（避免在 guard 执行前拆掉在途调用，也避免等 10 分钟才摘除导致按量付费）。
  const guardHandler = (exec) => {
    const name = exec?.tool?.name ?? exec?.name ?? exec?.definition?.name;
    const server = serverOfToolName(name, [...mounted.keys()]);
    if (!server) return undefined;
    if (allowedSet && typeof providerOfExec === "function") {
      let activeProvider;
      try { activeProvider = providerOfExec(exec); } catch { activeProvider = undefined; }
      // exec.agent 只保证 { id }。无法定位真实会话线路时不能乐观放行，
      // 否则旧版宿主/热重载边界会绕过额度隔离并产生错误记账。
      if (typeof activeProvider !== "string" || !allowedSet.has(activeProvider)) {
        return {
          reason: `百炼权益 MCP（${server}）仅限千问 Token Plan 线路使用，当前线路 "${activeProvider || "未知"}" 已拦截，避免跨插件误扣额度`,
        };
      }
    }
    // on-demand 模式的 mcp__<service>__load_tools 只负责把工具 schema 注入当前会话，
    // 不调用上游接口、不消耗权益额度，通过线路隔离后直接放行、不得记账。
    if (isMcpLoaderTool(name, server)) return undefined;
    const keys = equityKeysOfService(server);
    const charges = keys.map((key) => ({ key, units: equityUnitsForDispatch(key, exec?.arguments) }));
    if (budget && budget.enabled !== false) {
      for (const { key, units } of charges) {
        let equity;
        let service;
        try { equity = budget.equityState?.(key); } catch { equity = undefined; }
        try { service = budget.serviceQuotaState?.(key); } catch { service = undefined; }
        const hasEquity = Boolean(equity && Number.isFinite(equity.remaining));
        const hasService = Boolean(service && Number.isFinite(service.remaining));
        if (!hasEquity && !hasService) continue;
        const rawCapacity = (hasService ? Math.max(0, service.remaining) : 0)
          + (hasEquity ? Math.max(0, equity.remaining) : 0);
        const freeCapacity = Math.max(0, rawCapacity - reservedOf(key));
        if (freeCapacity <= 0 || units > freeCapacity) {
          if (freeCapacity <= 0 && !disposed) {
            queueMicrotask(() => { try { refresh(); } catch { /* best effort */ } });
          }
          return {
            reason: `权益额度不足（${key}）：本次需要 ${units}，剩余免费额度 ${freeCapacity}，已拦截以避免按量付费`,
          };
        }
      }
    }
    const text = String(name);
    const now = nowFn();
    observed.set(server, { tool: text.slice(`mcp__${server}__`.length), at: now });
    if (exec?.callId != null) {
      const id = String(exec.callId);
      if (!pendingCalls.has(id)) {
        pendingCalls.set(id, { server, at: now });
        bumpInflight(server, 1);
      }
    }
    for (const { key, units } of charges) {
      // 按真实计量单位记账（Q5）：字符/张/秒各有口径，一律记 1 会让余额虚高。
      try { budget?.record?.(key, units); } catch { /* 记账失败不影响调用 */ }
      if (key === "asr" && exec?.callId != null) pendingAsr.set(String(exec.callId), { placed: ASR_PLACEHOLDER_SECONDS, at: now });
    }
    return undefined;
  };

  let guardRegistered = false;
  let guardDispose = () => {};
  const ensureToolsGuard = () => {
    if (disposed || guardRegistered) return;
    const toolsSvc = resolveTools();
    if (!toolsSvc || typeof toolsSvc.guard !== "function") return;
    guardRegistered = true;
    const off = toolsSvc.guard(guardHandler);
    guardDispose = typeof off === "function" ? off : () => {};
  };
  ensureToolsGuard();
  if (!guardRegistered && typeof ctx.inject === "function") {
    try {
      ctx.inject(["tools"], () => {
        if (!disposed) ensureToolsGuard();
      });
    } catch { /* fallback to lazy ensureToolsGuard in rearm/refresh/poll */ }
  }

  /**
   * 权益 MCP 结果观察器（dsh-tools/lib/pipeline.js notifyResult）：
   * 1) asr 秒数校正（Q5）：只补自己派发过的调用；失败调用与拿不到时长的结果保持占位。
   * 2) 耗尽即摘：任一权益 MCP 调用完成后，若本地记账已令该服务对应权益两层均耗尽，
   *    立即 refresh() 卸载对应服务，避免后续最多 10 分钟仍继续调用导致按量后付费。
   */
  let resultOff = () => {};
  try {
    resultOff = ctx.on?.("tools/result", (exec, result) => {
      if (disposed) return;
      const id = exec?.callId == null ? "" : String(exec.callId);
      const asrEntry = id ? pendingAsr.get(id) : undefined;
      if (asrEntry !== undefined) {
        pendingAsr.delete(id);
        if (result?.isError !== true) {
          const seconds = asrSecondsFromResult(result?.value);
          const delta = seconds === null ? 0 : seconds - asrEntry.placed;
          if (delta > 0) {
            try { budget?.record?.("asr", delta); } catch { /* 记账失败不影响调用 */ }
          }
        }
      }
      const callEntry = id ? pendingCalls.get(id) : undefined;
      const trackedServer = callEntry?.server;
      if (trackedServer) {
        pendingCalls.delete(id);
        bumpInflight(trackedServer, -1);
      }
      const server = trackedServer
        ?? serverOfToolName(exec?.tool?.name ?? exec?.name ?? exec?.definition?.name, [...mounted.keys()]);
      const toolName = exec?.tool?.name ?? exec?.name ?? exec?.definition?.name;
      if (server && !isMcpLoaderTool(toolName, server) && mounted.has(server) && (!keyPresent || !shouldMountService(server, equityStates(), serviceQuotaStates()))) {
        refresh();
      }
    }) ?? (() => {});
  } catch { /* 宿主无该事件时退化为占位计数，由官方回源对齐 */ }

  // 跨 provider 执行隔离由 tools.guard 实现。不要通过 llm/stream 改写请求：
  // LOOP 的 GenerateOptions 深冻结，且宿主 next() 固定捕获原 options；即使复制
  // options 也不会改变最终适配器请求。全局 MCP 工具 schema 可能仍出现在其他
  // provider 的请求中，但非千问或无法定位线路的真实调用会被拒绝且不记账。

  // Key 是用户后补的：凭据一落盘就补挂，不用重启也不用手动刷新。
  let credentialOff = () => {};
  try {
    credentialOff = ctx.on?.("credentials/reference-updated", (ref) => {
      if (String(ref ?? "") !== apiKeyEnv) return;
      void rearm();
    }) ?? (() => {});
  } catch { /* 宿主无该事件时退化为定时 refresh */ }

  void rearm();

  // 冷启动竞态兜底：宿主 mcp-manager 是独立插件，可能比本插件晚就绪。
  // 没有可订阅的「服务出现」事件，所以用宿主 timer 轮询到它出现为止（出现即停，不长期占用）。
  // 注意：DSH 的 TimerService.setInterval/interval 返回 disposer 函数，不存在 clearInterval 方法。
  let managerPollOff = () => {};
  if (!manager) {
    const timer = ctx.get?.("timer");
    const poll = () => {
      if (disposed) return;
      ensureToolsGuard();
      if (manager) return;
      const hit = resolveManager();
      if (!hit) return;
      manager = hit;
      logger?.info?.(`${pluginName}: 宿主 mcpManager 已就绪，挂载 Harness 权益 MCP 通道`);
      const stop = managerPollOff;
      managerPollOff = () => {};
      try { stop(); } catch { /* 幂等 */ }
      void rearm();
    };
    try {
      if (typeof ctx.interval === "function") {
        const stop = ctx.interval(poll, 2_000);
        managerPollOff = () => { try { if (typeof stop === "function") stop(); else clearInterval(stop); } catch { /* 宿主已卸载 */ } };
      } else if (typeof timer?.interval === "function" || typeof timer?.setInterval === "function") {
        const fn = typeof timer.interval === "function" ? timer.interval : timer.setInterval;
        const handle = fn.call(timer, poll, 2_000);
        managerPollOff = () => {
          try {
            if (typeof handle === "function") handle();
            else if (typeof timer.clearInterval === "function") timer.clearInterval(handle);
            else clearInterval(handle);
          } catch { /* 宿主已卸载 */ }
        };
      } else {
        const handle = setInterval(poll, 2_000);
        handle.unref?.();
        managerPollOff = () => clearInterval(handle);
      }
    } catch { /* 拿不到 timer 就只靠权益回源时的 rearm 兜底 */ }
  }

  /**
   * 已**连通**的服务。抑制内置工具、切换生图通道都只认这个，不认「注册了」：
   * 连不上（401/网络）却把内置工具摘了，等于把搜索能力整个弄丢。
   * state 为 undefined 表示宿主没报状态（旧版 manager / 测试替身），退回按注册算。
   */
  const readyServices = () => [...mounted.keys()].filter((service) => {
    const state = hostStatusOf(service);
    return state === undefined || state === "connected";
  });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    try { credentialOff(); } catch { /* 宿主可能已先行卸载 */ }
    try { managerPollOff(); } catch { /* 同上 */ }
    try { guardDispose(); } catch { /* 宿主可能已先行卸载 */ }
    try { resultOff(); } catch { /* 宿主可能已先行卸载 */ }
    pendingAsr.clear();
    pendingCalls.clear();
    inflightByService.clear();
    reservedUnits.clear();
    for (const service of [...mounted.keys()]) {
      const off = mounted.get(service);
      mounted.delete(service);
      try { off(); } catch { /* 卸载期失败不阻塞插件 settle */ }
    }
  };

  /**
   * 经 MCP 调一次上游工具（供生图工具走权益通道）。
   *
   * 不猜上游工具名与参数：从**宿主已注册的适配定义**里取真实名字和 JSON Schema，
   * 由调用方按 schema 组参数。执行走宿主同一套适配器（图片投影、取消、错误归一）。
   * 返回 { tool, value }；value 形如 { content:[...], structuredContent? }。
   * 找不到工具或调用失败时抛错，调用方决定是否回落模型通道。
   */
  const extractMcpErrorText = (value) => {
    if (Array.isArray(value?.content)) {
      const texts = value.content
        .filter((item) => item && typeof item.text === "string" && item.text.trim())
        .map((item) => item.text.trim());
      if (texts.length > 0) return texts.join(" ").slice(0, 300);
    }
    if (typeof value?.message === "string" && value.message.trim()) return value.message.trim().slice(0, 300);
    if (typeof value?.error === "string" && value.error.trim()) return value.error.trim().slice(0, 300);
    if (value?.structuredContent) {
      try { return JSON.stringify(value.structuredContent).slice(0, 300); } catch { /* ignore */ }
    }
    return "未知错误";
  };

  const callTool = async (service, exec, pick, buildArgs) => {
    if (!manager) manager = resolveManager();
    ensureToolsGuard();
    if (!manager) throw new Error("宿主 mcpManager 尚未就绪");
    if (!keyPresent) throw new Error(`未配置百炼按量付费 Key（${apiKeyEnv}）`);
    const tools = resolveTools();
    const prefix = mcpToolPrefix(service);
    // 优先使用带会话作用域的 visible(agent) / getAll(agent)，避免 unscoped definitions() 拿不到按需加载到当前会话的工具。
    const listToolDefs = () => {
      if (typeof tools?.visible === "function") {
        const map = tools.visible(exec?.agent);
        if (map instanceof Map) {
          const out = [];
          for (const [toolName, candidate] of map.entries()) {
            if (candidate && typeof candidate.execute === "function") out.push(candidate);
            else if (typeof tools.registered === "function") {
              try {
                const resolved = tools.registered(toolName, exec?.agent);
                if (resolved) out.push(resolved);
              } catch { /* ambiguous or unavailable */ }
            }
          }
          return out;
        }
      }
      if (typeof tools?.getAll === "function") {
        try { return tools.getAll(exec?.agent) ?? []; } catch { return []; }
      }
      if (typeof tools?.definitions === "function") return tools.definitions() ?? [];
      return [];
    };
    const pickFrom = (list) => pick(list.map((def) => ({
      name: String(def.name).slice(prefix.length),
      description: def.description ?? "",
      inputSchema: def.parameters,
    })), list);

    const allDefs = listToolDefs().filter((def) => String(def?.name ?? "").startsWith(prefix));
    if (allDefs.length === 0) throw new Error(`${service} 尚未就绪（MCP 未连通或工具未同步）`);
    let defs = allDefs.filter((def) => !isMcpLoaderTool(def?.name, service));
    let chosen = defs.length > 0 ? pickFrom(defs) : undefined;
    // on-demand 模式：即便同服务已有兄弟工具载入（defs.length > 0），若目标工具未命中且存在 load_tools，
    // 仍应通过按需目录拉取目标工具后再匹配。
    if (!chosen) {
      const loaderDef = allDefs.find((def) => isMcpLoaderTool(def?.name, service));
      if (loaderDef && typeof loaderDef.execute === "function") {
        const catalogText = typeof loaderDef.guidance?.text === "function"
          ? loaderDef.guidance.text()
          : typeof loaderDef.guidance?.text === "string"
            ? loaderDef.guidance.text
            : "";
        const catalogCandidates = parseOnDemandCatalog(catalogText);
        if (catalogCandidates.length === 0) {
          throw new Error(`${service} 按需目录为空（MCP 工具尚未同步）`);
        }
        const chosenFromCatalog = pick(catalogCandidates, catalogCandidates.map(() => loaderDef));
        if (!chosenFromCatalog?.rawName) {
          throw new Error(`${service} 没有可用的目标工具（目录：${catalogCandidates.map((c) => c.name).join(", ")}）`);
        }
        await loaderDef.execute({ tools: [chosenFromCatalog.rawName] }, exec);
        defs = listToolDefs().filter((def) =>
          String(def?.name ?? "").startsWith(prefix) && !isMcpLoaderTool(def?.name, service));
        if (defs.length === 0) {
          throw new Error(`${service} 按需加载 ${chosenFromCatalog.rawName} 后仍未找到工具定义`);
        }
        chosen = pickFrom(defs);
      } else if (defs.length === 0) {
        throw new Error(`${service} 尚未就绪（MCP 未连通或工具未同步）`);
      }
    }
    if (!chosen) throw new Error(`${service} 没有可用的目标工具（现有：${defs.map((d) => d.name).join(", ")}）`);
    const { rawName, definition } = chosen;
    const args = buildArgs(definition.parameters ?? {}, rawName);
    observed.set(service, { tool: rawName, at: nowFn() });
    bumpInflight(service, 1);
    try {
      const value = await definition.execute(args, exec);
      if (value?.isError === true) {
        throw new Error(`MCP 工具 ${service}/${rawName} 返回错误：${extractMcpErrorText(value)}`);
      }
      return { tool: rawName, value };
    } finally {
      bumpInflight(service, -1);
      if (!disposed && mounted.has(service) && (!keyPresent || !shouldMountService(service, equityStates(), serviceQuotaStates()))) {
        refresh();
      }
    }
  };

  return {
    dispose,
    refresh,
    rearm,
    callTool,
    reserve,
    release,
    reserved: reservedOf,
    mountedServices: () => [...mounted.keys()],
    readyServices,
    /** 某项权益此刻是否真的走 MCP（连通 + 第一层或第二层还有免费余额）。生图/语音工具据此决定通道。 */
    usesEquity: (key) => {
      if (!keyPresent || !manager) return false;
      const ready = new Set(readyServices());
      const hit = EQUITY_MCP_SERVICES.find((item) => item.key === key);
      if (!hit || !ready.has(hit.service)) return false;
      const svc = budget?.serviceQuotaState?.(key);
      if (svc && Number.isFinite(svc.remaining) && svc.remaining > 0) return true;
      const state = budget?.equityState?.(key);
      return !state || !Number.isFinite(state.remaining) || state.remaining > 0;
    },
    status: () => ({
      enabled: true,
      // 宿主 manager 还没出现时如实说「待就绪」，不要报成 mounted/missing-key。
      reason: !manager ? "no-manager" : (!keyPresent ? "missing-key" : (mounted.size ? "mounted" : "none-mounted")),
      host: baseHost,
      toolLoading: resolvedToolLoading,
      credentialRef: apiKeyEnv,
      keyPresent,
      servers: wanted.map((service) => ({
        service,
        equityKeys: equityKeysOfService(service),
        ...(states.get(service) ?? { mounted: false }),
        state: hostStatusOf(service),
        lastTool: observed.get(service)?.tool,
      })),
    }),
  };
}

/** 供 adapter 用：把「已被 MCP 接管且连通」的内置工具从本次声明里剔除。 */
export function filterMcpShadowedBuiltins(tools, mcp, requestTools = []) {
  const list = typeof mcp?.readyServices === "function" ? mcp.readyServices()
    : typeof mcp?.mountedServices === "function" ? mcp.mountedServices() : null;
  if (!list) return { tools, taken: [] };
  const available = list.filter((service) => {
    const prefix = mcpToolPrefix(service);
    return requestTools.some((tool) => tool?.name?.startsWith(prefix));
  });
  const suppressed = new Set(suppressedBuiltins(available));
  if (suppressed.size === 0) return { tools, taken: [] };
  const taken = [];
  const kept = (tools ?? []).filter((type) => {
    if (!suppressed.has(type)) return true;
    taken.push(type);
    return false;
  });
  return { tools: kept, taken };
}

/**
 * 面板用：每项权益此刻的消耗来源。
 * equity = 走 MCP、扣官方权益额度；credits = 走模型 API/内置工具、扣 Credits。
 * 只有「挂着且宿主报 connected」才算 equity —— 否则面板会谎报省钱。
 */
export function equityChannel(key, mcpStatus) {
  if (!mcpStatus?.enabled || mcpStatus.keyPresent === false) return "credits";
  if (mcpStatus.reason === "no-manager") return "credits";
  const hit = (mcpStatus.servers ?? []).find((item) => (item.equityKeys ?? []).includes(key));
  if (!hit?.mounted) return "credits";
  if (hit.state !== undefined && hit.state !== "connected") return "credits";
  return "equity";
}

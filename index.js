import z from "@deepseek-ai/schemastery";
import { RetryPolicySchema } from "@deepseek-ai/dsh-llm";
import { DynamicCatalog, DEFAULT_DOC_SOURCES, defaultCatalogCachePath } from "./lib/catalog.js";
import { CatalogFeed } from "./lib/catalog-feed.js";
import { QwenTokenPlanAdapter } from "./lib/adapter.js";
import { registerMediaTools } from "./lib/media-tools.js";
import { normalizeHarnessMode } from "./lib/harness.js";
import { HarnessBudget } from "./lib/budget.js";
import { fetchTierInfo, fetchEquityInfo, fetchServiceQuotas, isAuthExpiredError } from "./lib/gateway.js";
import { QwenConsoleAuth } from "./lib/console-auth.js";
import { createProxyFetch, redactProxyUrl } from "./lib/proxy.js";
import { trustedRouteRequest } from "./lib/route-guard.js";
import { handleCredentialRoute } from "./lib/credential-route.js";
import { SITE_ENDPOINTS, deriveRoute, isAutoEndpoint, detectSite } from "./lib/site.js";
import { registerEquityMcp, equityChannel, MCP_HOSTS } from "./lib/mcp-equity.js";

const DEFAULT_ENDPOINT = SITE_ENDPOINTS.cn;
const DEFAULT_IMAGE_MODELS = ["qwen-image-3.0-pro", "wan2.7-image", "wan2.7-image-pro"];
const DEFAULT_VIDEO_MODELS = ["wan3.0-video"];
const ROUTE_PREFIX = "/qwen-token-plan-full";

export const name = "dsh-qwen-token-plan-full";
export const inject = ["llm", "timer", "credentials"];

// DSH settings discover credential inputs through the Config schema's role.
export const Config = z.object({
  providerId: z.string().default("qwen-token-plan-full"),
  displayName: z.string().default("千问 Token Plan 全能版"),
  apiKeyEnv: z.string().role("credential-ref").default("QWEN_TOKEN_PLAN_CN_API_KEY"),
  // "auto"：启动时并发探测国内站/国际站的 /models，谁 200 用谁（key 与地域绑定，
  // 跨地域一律 401，见 lib/site.js）。显式写死一个 URL 则完全跳过探测。
  endpoint: z.string().default("auto").description("Responses 端点。留空或 auto = 启动时自动判定国内站/国际站（两站点 key 不通用，跨站一律 401）；也可显式写死 URL。"),
  chatEndpoint: z.string().description("Chat Completions 端点。留空则由 endpoint 自动派生（/responses → /chat/completions）。"),
  harness: z.any().default("auto"),
  mediaTools: z.boolean().default(true),
  // Harness 权益 MCP 通道（2026-11-23）：Token Plan 专属 Key（sk-sp-）只抵扣 Credits，
  // 官方明确「不用于 Harness 服务」。要真正消耗套餐单列的 7 项权益，必须用百炼
  // 按量付费 Key（sk- / sk-ws-）调 MCP。这里配的就是那把 Key 的凭据名。
  bailianApiKeyEnv: z.string().role("credential-ref").default("BAILIAN_PAYG_API_KEY")
    .description("百炼按量付费 Key（sk- / sk-ws-）的凭据名。配好后 7 项权益走 MCP：扣权益额度、不花 Credits；没配则一切照旧走模型 API 扣 Credits。"),
  // auto = 有 Key 就挂全部权益服务；off = 完全不挂；也可显式列服务名（逗号分隔）。
  mcpEquity: z.any().default("auto")
    .description("权益 MCP 通道：auto（有 Key 就挂）/ off（不挂）/ 显式服务名列表，如 TextGenerateImage,EnhancedSearch。"),
  mcpToolLoading: z.union(["on-demand", "eager"]).default("on-demand")
    .description("权益 MCP 工具加载模式：on-demand（默认，按需加载，显著减少每轮请求的工具 schema Token 消耗）/ eager（启动即全量注入）。"),
  mcpHost: z.string().default(MCP_HOSTS.cn)
    .description("MCP 服务基址。默认百炼 DashScope；千问 AI 平台 One Key 用 https://maas.qianwenaiapi.com。"),
  promptCacheKey: z.boolean().default(true)
    .description("是否为同一会话发送确定性脱敏 prompt_cache_key 以提高前缀 KV Cache 命中率（上游不识别时自动无感降级重试）。"),
  // 官方抵扣顺序是「服务自带免费额度 → Token Plan 附赠权益 → 88 折后付费」。
  // 只读第二层会看到「20/20 满格」而误判调用没走通（2026-11-23 实测），故两层都拉。
  // false 时只拉第二层（省两次控制台请求），面板退回单层显示。
  serviceQuotas: z.boolean().default(true)
    .description("是否同时拉取「服务自带免费额度」（第一层，官方先扣它）。关闭后面板只显示 Token Plan 附赠权益。"),
  models: z.array(z.any()).default([]),
  excludeModels: z.array(z.string()).default([]),
  imageModels: z.array(z.string()),
  videoModels: z.array(z.string()),
  defaultImageModel: z.string(),
  defaultVideoModel: z.string(),
  catalogRefreshMinutes: z.number().min(1).default(30),
  // 套餐余量刷新周期：1 小时。
  tierRefreshHours: z.number().min(0.5).default(1),
  // 可选：阿里云 AccessKey（用于无浏览器直连百炼 CLI 网关查额度；不配则走面板一键阿里云 OAuth 授权）。
  accessKeyIdEnv: z.string().role("credential-ref").default("ALIBABA_CLOUD_ACCESS_KEY_ID"),
  accessKeySecretEnv: z.string().role("credential-ref").default("ALIBABA_CLOUD_ACCESS_KEY_SECRET"),
  tier: z.string().default("auto"),
  harnessBudget: z.any(),
  // 出站代理：留空读 HTTPS_PROXY/HTTP_PROXY/ALL_PROXY 环境变量；"none"/"off"/"direct" 强制直连。
  // Node 默认不继承系统代理，需要时由这里显式指定（仅支持 http/https）。
  proxy: z.string().default(""),
  // 空闲超时（不是总时长）：多久没有新字节算卡死。跨境静默窗口比国内长得多
  // （中间 NAT / 机场节点的空闲回收更激进），60s 会把健康请求误杀，故默认 120s。
  // 必须与 retryPolicy 成对调：最坏墙钟 = requestTimeoutMs × (1 + maxRetries)。
  requestTimeoutMs: z.number().min(1_000).default(120_000).description("空闲超时（毫秒，不是总时长）：多久没有新字节算卡死。跨境静默窗口比国内长，60s 会误杀健康请求，故默认 120000。与重试次数成对调：最坏墙钟 = 本值 ×(1 + maxRetries)。"),
  // 请求重试策略（DSH 的 llm-retry 在 provider 配置下读取，见 dsh-llm 的 RetryPolicySchema）。
  // 跨境每次重试都要重新全量上传整段历史，DSH 默认的 5 次会把一次抖动放大成分钟级假死，
  // 所以这里默认降到 2 次、退避起点抬到 1000ms；同时把 STREAM_CLOSED 显式纳入可重试码，
  // 避免跨境代理/网关在终止事件前干净关闭连接（clean EOF）时一次也不重试直接失败。
  retryPolicy: RetryPolicySchema.default({
    mode: "normal",
    maxRetries: 2,
    retryableCodes: ["EMPTY_RESPONSE", "RATE_LIMIT", "SERVER", "TIMEOUT", "TRANSPORT", "STREAM_CLOSED"],
    backoff: { initialDelayMs: 1_000, maxDelayMs: 10_000, jitterRatio: 0.1 },
  }).description("请求重试策略（交给宿主 llm-retry 执行）。跨境每次重试都要重传整段历史，DSH 默认的 5 次会把一次抖动放大成分钟级假死，故默认 2 次、退避起点抬到 1000ms。"),
  // false = 观察-only：不注册 adapter/provider（模型从选择器消失），面板/计数/媒体工具照常。
  // 聊天走手工 provider 时改插件不再中断请求；需要服务端内置工具时保持 true 并手动选本插件模型。
  registerProvider: z.boolean().default(true).description("是否注册模型 provider。false = 观察-only：模型从选择器消失，但面板计数、权益工具、目录补货照常工作（聊天走手工线路时改插件不再中断请求）。"),
  // 旁路观察名单：这些 provider 的模型调用也计入面板「本周期调用次数」（本插件 providerId 始终在内）。
  watchedProviders: z.array(z.string()).default(["qwentokenplan"]).description("旁路观察名单：这些 provider 的模型调用也计入面板「本周期调用次数」。本插件自身始终在内，无需重复填写。"),
  // 目录补货：定期从普通线路（pi-ai 手工 provider）自己的域名抓 /models，
  // 把新对话模型追加进它的 models 配置（只追加、真变化才写、免重启生效）。
  catalogFeed: z.boolean().default(true).description("目录补货：定期从普通线路自己的域名抓 /models，把新对话模型追加进它的 models 配置（只追加、真变化才写、免重启生效）。"),
  feedProvider: z.string().default("qwentokenplan").description("补货目标：新模型追加到哪个手工 provider 的 models 里。"),
  // 补货时是否翻译推理档位（reasoningEfforts + compat.thinkingFormat）；false 只补 id/name/容量/模态。
  feedReasoning: z.boolean().default(true).description("补货时是否翻译推理档位。false 则只补 id/名称/容量/模态，档位吃目标线路的默认值。"),
});

/** tierRefreshHours 宿主侧兜底缺省值，与 Config 默认保持一致。 */
const DEFAULT_TIER_REFRESH_HOURS = 1;

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

/** 路由守卫：实现见 lib/route-guard.js（含 DNS rebinding 的实测背景与取舍说明）。 */
function trustedRouteRequestFor(server) {
  // 本进程的绑定地址（如 "127.0.0.1"）：Host 除回环外，只允许等于它。
  const bindHost = (() => { try { return String(server?.host ?? ""); } catch { return ""; } })();
  const protocol = (() => { try { return typeof server?.protocol === "string" ? server.protocol : undefined; } catch { return undefined; } })();
  return (req) => trustedRouteRequest(req, bindHost, protocol);
}

export function apply(ctx, config = {}) {
  const providerId = String(config.providerId || "qwen-token-plan-full").trim() || "qwen-token-plan-full";
  const displayName = String(config.displayName || "千问 Token Plan 全能版").trim() || "千问 Token Plan 全能版";
  const apiKeyEnv = String(config.apiKeyEnv || "QWEN_TOKEN_PLAN_CN_API_KEY").trim() || "QWEN_TOKEN_PLAN_CN_API_KEY";
  const bailianApiKeyEnv = String(config.bailianApiKeyEnv || "BAILIAN_PAYG_API_KEY").trim() || "BAILIAN_PAYG_API_KEY";
  const harnessMode = normalizeHarnessMode(config.harness);

  // —— 端点：auto 先按国内站装配，启动探测出结果后整套 URL 一起换（见下方 effect）。——
  // route 是唯一的 URL 来源：adapter / catalog / media tools 都从它取值，
  // 避免「只改了对话端点，图片视频还打旧地域」这种半切换。
  const autoEndpoint = isAutoEndpoint(config.endpoint);
  const explicitChat = typeof config.chatEndpoint === "string" && config.chatEndpoint.trim() !== ""
    ? config.chatEndpoint.trim() : "";
  // 必须是**同一个对象**：media tools 注册时捕获了它的引用，探测出结果后只能就地改属性，
  // 换成新对象会让已注册的图片/视频工具永远拿着旧地域（2026-11-17）。
  const route = deriveRoute(autoEndpoint ? DEFAULT_ENDPOINT : String(config.endpoint).trim());
  if (explicitChat) route.chatEndpoint = explicitChat;
  let siteState = autoEndpoint
    ? { site: "auto", reason: "站点探测中" }
    : { site: "manual", reason: "用户显式指定 endpoint" };

  const registerProvider = config.registerProvider !== false;
  // 观察名单：手工 provider（默认 qwentokenplan）+ 本插件自身。媒体工具门控同用此名单。
  const watchedProviders = Array.isArray(config.watchedProviders)
    ? config.watchedProviders.map(String) : ["qwentokenplan"];
  const watched = new Set([providerId, ...watchedProviders]);

  const overrides = Array.isArray(config.models) ? config.models : [];
  const excludes = Array.isArray(config.excludeModels)
    ? config.excludeModels.map((s) => String(s).trim()).filter(Boolean)
    : [];
  const refreshMinutes = Number.isFinite(config.catalogRefreshMinutes) && config.catalogRefreshMinutes >= 1
    ? config.catalogRefreshMinutes : 30;
  const tierRefreshHours = Number.isFinite(config.tierRefreshHours) && config.tierRefreshHours >= 0.5
    ? config.tierRefreshHours : DEFAULT_TIER_REFRESH_HOURS;

  // 出站代理：Node 的 fetch 不读系统代理设置，需要时由配置或环境变量显式指定。
  // 未配置且无环境变量时原样返回原生 fetch —— 行为与改动前完全一致。
  const proxyFetch = createProxyFetch({ proxy: config.proxy, logger: ctx.logger });
  const proxyLabel = redactProxyUrl(proxyFetch.proxyUrl);
  if (proxyLabel) ctx.logger?.info?.(`${name}: 出站请求经代理 ${proxyLabel}`);

  const catalog = new DynamicCatalog({
    ctx, modelsUrl: route.modelsUrl, apiKeyEnv, pluginName: name, overrides, excludes, logger: ctx.logger,
    fetchImpl: proxyFetch,
    cacheFile: defaultCatalogCachePath(),
    docSources: DEFAULT_DOC_SOURCES,
  });

  // 服务端权益调用预算：上限按 Token Plan 等级自动推导（网关 quota-config ÷ perCallCredits）。
  const budget = new HarnessBudget({ config, logger: ctx.logger });

  // 会话 → 当前 provider 映射（由下方 session/event 观察器维护，同时供权益 MCP guard 做跨 provider 拦截）。
  const sessionProviders = new WeakMap();

  // Harness 权益 MCP 通道：有百炼按量付费 Key 才挂（没 Key 挂了也是 401）。
  // 挂上后该能力从服务端内置工具手里接管过来 —— 内置工具走模型 API 只扣 Credits，
  // MCP 才真正消耗套餐单列的权益额度。额度耗尽自动摘除、内置工具回来（用户选定策略）。
  const mcp = registerEquityMcp(ctx, {
    apiKeyEnv: bailianApiKeyEnv,
    host: String(config.mcpHost || MCP_HOSTS.cn),
    mode: config.mcpEquity,
    toolLoading: config.mcpToolLoading,
    budget, logger: ctx.logger, pluginName: name,
    allowedProviders: watched,
    providerOfExec: (exec) => {
      const direct = exec?.agent?.model?.current?.()?.provider;
      if (typeof direct === "string" && direct !== "") return direct;
      const id = exec?.agent?.id;
      if (typeof id !== "string" || id === "") return undefined;
      // 兜底：旧版宿主 ToolExecution.agent 只有 SessionId，无 model.current()，
      // 通过 sessions.get(id) 复用 request/header 的观察映射。
      try {
        const session = ctx.get?.("sessions")?.get?.(id);
        return sessionProviders.get(session);
      } catch { return undefined; }
    },
  });

  let stopped = false;
  const lifetime = new AbortController();

  // 目录补货器：聊天固定走普通线路时，新模型由这里补进普通线路的名单（见 lib/catalog-feed.js）。
  const feed = config.catalogFeed === false ? null : new CatalogFeed({
    ctx, catalog, feedProvider: String(config.feedProvider || "qwentokenplan"),
    feedReasoning: config.feedReasoning !== false,
    pluginName: name, fetchImpl: proxyFetch, logger: ctx.logger,
    signal: lifetime.signal,
  });

  let resolveSiteForRequestRef = null;
  const adapter = new QwenTokenPlanAdapter({
    ctx, catalog, providerId, displayName, apiKeyEnv,
    endpoint: route.endpoint, chatEndpoint: route.chatEndpoint, harnessMode,
    pluginName: name, budget, mcp, fetchImpl: proxyFetch,
    awaitSite: autoEndpoint ? () => resolveSiteForRequestRef?.() : undefined,
    promptCacheKey: config.promptCacheKey !== false,
    // 两个跨境旋钮必须真的传下去：不传就是恒 60s + 宿主默认 5 次重试（2026-11-17 修复）。
    requestTimeoutMs: config.requestTimeoutMs,
    retryPolicy: config.retryPolicy,
  });

  if (registerProvider) {
    ctx.llm.registerConfigurableProviders([{
      provider: providerId,
      displayName,
      settingsNs: ctx.fiber.entry?.options.id ?? "qwen-token-plan-full",
      settingsPath: [],
      declared: false,
      defaultBaseURL: route.endpoint,
      nativeAuth: { env: [apiKeyEnv], oauth: false },
    }]);
  }

  const refreshSignal = () => AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)]);
  // 原始网关报文可能含账号或请求信息，面板只接收固定原因。
  const errorText = (error) => {
    if (error?.apiCode === "Bad Request") return "阿里云拒绝了查询请求，暂时无法获取数据";
    if (isAuthExpiredError(error)) return "授权已过期，请重新授权";
    if (error?.name === "TimeoutError") return "查询超时";
    return "暂时无法获取数据";
  };
  // 能力探测要独立预算：每个新模型 11 次串行真实生成请求，30s 的目录刷新预算装不下。
  // 2026-11-18 线上实测同一个 qwen4-max-preview：30s → 只发出 10 个请求、maxTokens
  // 探成 131072；180s → 11 个请求、393216（真值）。被掐的位置随网络抖动而变，
  // 结果不稳定，且降级值会被缓存固化。/models 本身仍用 30s（那只是一个 GET）。
  const PROBE_BUDGET_MS = 180_000;
  const probeSignal = () => AbortSignal.any([lifetime.signal, AbortSignal.timeout(PROBE_BUDGET_MS)]);
  // 面板点刷新时最多同步等这么久，之后先回旧快照、探测转后台。必须显著小于前端的
  // REFRESH_TIMEOUT_MS（45s，lib/client.js），否则用户等到的是前端超时报错而不是状态。
  const FOREGROUND_REFRESH_WAIT_MS = 8_000;

  // 等级信息：立即取一次，之后按 tierRefreshHours（默认 1 小时）周期刷新；
  // 鉴权完全脱离 dsh-chrome-bridge 与浏览器 Cookie：支持阿里云官方 OAuth 2.0 PKCE（自动续期）
  // 或静态 AK/SK（ALIBABA_CLOUD_ACCESS_KEY_ID / ALIBABA_CLOUD_ACCESS_KEY_SECRET）直连百炼 CLI 网关。
  const accessKeyIdEnv = String(config.accessKeyIdEnv || "ALIBABA_CLOUD_ACCESS_KEY_ID").trim() || "ALIBABA_CLOUD_ACCESS_KEY_ID";
  const accessKeySecretEnv = String(config.accessKeySecretEnv || "ALIBABA_CLOUD_ACCESS_KEY_SECRET").trim() || "ALIBABA_CLOUD_ACCESS_KEY_SECRET";
  const consoleSiteOf = () => (
    siteState?.site === "intl" || /ap-southeast-1|dashscope-intl/i.test(route?.endpoint ?? "")
      ? "international"
      : "domestic"
  );

  const consoleAuth = new QwenConsoleAuth({
    ctx,
    fetchImpl: proxyFetch,
    logger: ctx.logger,
    accessKeyIdEnv,
    accessKeySecretEnv,
    getSite: consoleSiteOf,
    onSuccess: async () => {
      if (stopped) return;
      await handleQuotaAuthChanged({ resetSnapshots: true });
    },
  });

  /** 包装百炼 CLI 网关调用：遇到令牌失效（NotLogined / 401）自动刷新一次 cliAccessToken 重试。 */
  const withCliSession = async (fn, signal) => {
    const session = await consoleAuth.resolveCliSession({ signal });
    if (!session) return { missing: true };
    try {
      return { missing: false, value: await fn(session) };
    } catch (error) {
      if (stopped || !isAuthExpiredError(error)) throw error;
      const refreshed = await consoleAuth.resolveCliSession({ forceRefresh: true, signal });
      if (!refreshed) throw error;
      return { missing: false, value: await fn(refreshed) };
    }
  };

  let quotaRefreshGen = 0;
  // 服务免费额度接口在部分站点/账号上会稳定返回 Bad Request，重试没有意义，
  // 且面板每次打开/刷新都会再打一次。只对服务额度这一路单独退避 30 分钟：
  // 套餐信息、套餐权益照常刷新；凭据或站点切换时由 handleQuotaAuthChanged 重置。
  const SERVICE_QUOTA_BACKOFF_MS = 30 * 60_000;
  let serviceQuotaBackoffUntil = 0;
  const SERVICE_QUOTA_SKIPPED = Symbol("service-quota-skipped");
  const serviceQuotaBackoffText = () => {
    const left = Math.max(1, Math.ceil((serviceQuotaBackoffUntil - Date.now()) / 60_000));
    return `阿里云拒绝了服务额度查询，约 ${left} 分钟后重试`;
  };
  let tierRefreshing = null;
  let tierPendingRerun = false;
  let tierRetryTimer = null;
  // 「60 秒后自动重试一次」必须名副其实：重试再失败不再排下一次，
  // 否则断网时每分钟 fetch+setTierFallback→budget#save 无限写盘。
  let tierRetried = false;
  const refreshTier = () => {
    if (tierRefreshing) {
      tierPendingRerun = true;
      return tierRefreshing;
    }
    const startGen = quotaRefreshGen;
    tierPendingRerun = false;
    tierRefreshing = (async () => {
      try {
        const signal = refreshSignal();
        const res = await withCliSession(
          (session) => fetchTierInfo({
            token: session.token,
            site: session.site,
            region: session.region,
            gatewayOrigin: session.gatewayOrigin,
            fetchImpl: proxyFetch,
            signal,
          }),
          signal,
        );
        if (stopped || startGen !== quotaRefreshGen) return;
        if (res.missing) {
          budget.setTierFallback("尚未授权额度查询（点面板「授权登录」或配置阿里云 AccessKey）");
          return;
        }
        const info = res.value;
        const fallbackSpec = typeof config.tier === "string" && config.tier && config.tier !== "auto"
          ? config.tier.trim().toLowerCase()
          : "standard";
        budget.setTier({
          ...info,
          specCode: info.specCode || fallbackSpec,
        });
        tierRetried = false;
        return !info.partial;
      } catch (error) {
        if (stopped || startGen !== quotaRefreshGen) return;
        const reason = error instanceof Error ? error.message : String(error);
        budget.setTierFallback(reason);
        if (!tierRetried) {
          tierRetried = true;
          const retry = () => { tierRetryTimer = null; if (!stopped) refreshTier().catch(() => {}); };
          tierRetryTimer = typeof ctx.timeout === "function" ? ctx.timeout(retry, 60_000) : setTimeout(retry, 60_000);
        }
      } finally {
        const needsRerun = !stopped && (quotaRefreshGen !== startGen || tierPendingRerun);
        tierRefreshing = null;
        if (needsRerun && quotaRefreshGen !== startGen) {
          tierPendingRerun = false;
          refreshTier().catch(() => {});
        } else {
          tierPendingRerun = false;
        }
      }
    })();
    return tierRefreshing;
  };

  // 权益明细（每项权益 剩余/周期配额，与官方 bl token-plan harness-quota 同源）：
  // 每 10 分钟刷新一次 + 面板点「刷新」强制回源；失败保留旧数据（面板回退静态配额）。
  const EQUITY_REFRESH_MS = 10 * 60_000;
  let equityRefreshing = null;
  let equityPendingRerun = false;
  const refreshEquities = () => {
    if (equityRefreshing) {
      equityPendingRerun = true;
      return equityRefreshing;
    }
    const startGen = quotaRefreshGen;
    equityPendingRerun = false;
    equityRefreshing = (async () => {
      const failures = {};
      try {
        const signal = refreshSignal();
        const session = await consoleAuth.resolveCliSession({ signal });
        if (stopped || startGen !== quotaRefreshGen) return failures;
        if (!session) {
          const reason = "尚未授权额度查询（点面板「授权登录」或配置阿里云 AccessKey）";
          failures.equities = reason;
          if (config.serviceQuotas !== false) failures.serviceQuotas = reason;
          return failures;
        }
        const fetchWithRetry = async (runner) => {
          try {
            return await runner(session);
          } catch (error) {
            if (stopped || startGen !== quotaRefreshGen || !isAuthExpiredError(error)) throw error;
            const refreshed = await consoleAuth.resolveCliSession({ forceRefresh: true, signal });
            if (!refreshed) throw error;
            return await runner(refreshed);
          }
        };
        const serviceQuotasEnabled = config.serviceQuotas !== false;
        const serviceBackedOff = serviceQuotasEnabled && serviceQuotaBackoffUntil > Date.now();
        const [equityResult, serviceResult] = await Promise.allSettled([
          fetchWithRetry((s) => fetchEquityInfo({
            token: s.token, site: s.site, region: s.region, gatewayOrigin: s.gatewayOrigin,
            fetchImpl: proxyFetch, signal,
          })),
          serviceQuotasEnabled
            ? (serviceBackedOff
              ? Promise.resolve(SERVICE_QUOTA_SKIPPED)
              : fetchWithRetry((s) => fetchServiceQuotas({
                token: s.token, site: s.site, region: s.region, gatewayOrigin: s.gatewayOrigin,
                fetchImpl: proxyFetch, signal,
              })))
            : Promise.resolve(null),
        ]);
        if (stopped || startGen !== quotaRefreshGen) return failures;
        let quotaUpdated = false;
        if (equityResult.status === "fulfilled") {
          budget.setEquities(equityResult.value);
          quotaUpdated = true;
        } else {
          failures.equities = errorText(equityResult.reason);
        }
        if (serviceQuotasEnabled) {
          if (serviceResult.status === "fulfilled" && serviceResult.value === SERVICE_QUOTA_SKIPPED) {
            failures.serviceQuotas = serviceQuotaBackoffText();
          } else if (serviceResult.status === "fulfilled" && serviceResult.value !== null) {
            serviceQuotaBackoffUntil = 0;
            budget.setServiceQuotas(serviceResult.value);
            quotaUpdated = true;
          } else {
            failures.serviceQuotas = serviceResult.status === "rejected"
              ? errorText(serviceResult.reason)
              : "服务免费额度返回为空";
            if (serviceResult.status === "rejected" && serviceResult.reason?.apiCode === "Bad Request") {
              serviceQuotaBackoffUntil = Date.now() + SERVICE_QUOTA_BACKOFF_MS;
            }
          }
        }
        if (quotaUpdated) mcp.refresh();
        return failures;
      } catch (error) {
        // 保留旧数据；把具体失败原因交给面板，下轮周期或面板刷新再试。
        if (!stopped && startGen === quotaRefreshGen) {
          const reason = errorText(error);
          failures.equities = failures.equities || reason;
          if (config.serviceQuotas !== false) failures.serviceQuotas = failures.serviceQuotas || reason;
        }
        return failures;
      }
      finally {
        const needsRerun = !stopped && (quotaRefreshGen !== startGen || equityPendingRerun);
        equityRefreshing = null;
        if (needsRerun && quotaRefreshGen !== startGen) {
          equityPendingRerun = false;
          refreshEquities().catch(() => {});
        } else {
          equityPendingRerun = false;
        }
      }
    })();
    return equityRefreshing;
  };

  /** AK/SK 凭据变更或站点切换后统一触发额度重刷：清除失活态旧快照并防在途竞态。 */
  const handleQuotaAuthChanged = async ({ resetSnapshots = false } = {}) => {
    if (stopped) return;
    const gen = ++quotaRefreshGen;
    serviceQuotaBackoffUntil = 0;
    consoleAuth.invalidateTokenCache();
    if (resetSnapshots) {
      await budget.clearRemoteSnapshots();
      const authNow = await consoleAuth.authState();
      if (stopped || gen !== quotaRefreshGen) return;
      if (authNow.mode === "none") {
        budget.setTierFallback("尚未授权额度查询（点面板「授权登录」或配置阿里云 AccessKey）");
        mcp.refresh();
        return;
      }
    }
    await Promise.allSettled([refreshTier(), refreshEquities()]);
  };

  const makeTimer = (fn, ms) => (typeof ctx.interval === "function" ? ctx.interval(fn, ms) : setInterval(fn, ms));
  const clearTimer = (t) => { try { if (typeof t === "function") t(); else { clearInterval(t); clearTimeout(t); } } catch { /* best effort */ } };
  // options.reprobe=true 用于「上次被掐断」的恢复：清掉探测缓存重探。
  // options.foreground=true 用于面板手动刷新（HTTP 请求）：此时**不等**能力探测。
  // 为什么必须分开：面板 fetch 有 45s 上限（lib/client.js REFRESH_TIMEOUT_MS），而探测
  // 预算是 180s；让用户的一个点击同步等最长 3 分钟的付费生成，只会等到前端超时报错、
  // 后台却还在花钱。所以前台刷新只保证「目录 + 余额」立刻回来，探测转后台继续，
  // 探完由 emitAdaptersUpdated 通知宿主，下一轮轮询自然看到新规格。
  const notifyCatalogUpdated = () => {
    if (stopped || !registerProvider) return;
    if (typeof ctx.emit === "function") ctx.emit("llm/models-updated", providerId);
    if (typeof ctx.llm?.emitAdaptersUpdated === "function") ctx.llm.emitAdaptersUpdated();
  };
  let feedTriggerTimer = null;
  const refreshCatalog = (options = {}) => {
    const { foreground = false, ...rest } = options;
    // 信号工厂交给 catalog：排队期间不启动超时计时，出队执行时才创建新的 30s/180s 预算；
    // 工厂内部仍组合 lifetime.signal，卸载取消不会被延迟。
    const task = catalog.refresh(refreshSignal, { probeSignal, ...rest }).then((updated) => {
      if (updated) notifyCatalogUpdated();
      return updated;
    });
    if (!foreground) return task;
    // 目录部分（/models，30s 预算）与探测部分（180s）之间没有可观测的分界点，
    // 所以前台只给 task 一个短观察窗：窗内完成就用真结果，否则先回旧快照。
    // 任务本身**不取消**（探测已在跑，取消等于白花钱），完成后若目录更新则补跑一次 triggerFeed。
    let timedOut = false;
    let fgTimer = null;
    const clearFgTimer = () => {
      if (fgTimer !== null) {
        clearTimeout(fgTimer);
        fgTimer = null;
      }
    };
    task.then((updated) => {
      if (timedOut && updated && !stopped && feed) triggerFeed();
    }).catch(() => {}).finally(() => {
      clearFgTimer();
    });
    return Promise.race([
      task,
      new Promise((r) => {
        fgTimer = setTimeout(() => { fgTimer = null; timedOut = true; r(false); }, FOREGROUND_REFRESH_WAIT_MS);
        fgTimer.unref?.();
      }),
    ]);
  };
  // 目录刷新后顺带补货。关键坑（2026-11-17 实测）：HMR 事务用 AsyncLocalStorage 标记，
  // 异步链会继承——启动 tick 生在事务里，延后多久的定时器回调都仍带标记，直接调
  // configEditor.edit 必报 "HMR transactions cannot be nested"。而 HTTP 处理器跑在
  // webServer 启动时的干净上下文里，所以补货经「回环自触发」执行：定时端只发一个
  // loopback POST /feed，真正的 edit 在服务端处理器里做。无 webServer 的组合（headless）
  // 没有 HMR，直接调即可。
  const triggerFeed = () => {
    if (stopped || !feed) return;
    let origin;
    try { origin = ctx.get?.("webServer")?.getOrigin?.(); } catch { /* 监听未绑定 */ }
    if (!origin) { feed.run().catch(() => {}); return; }
    let targetUrl;
    try {
      const parsed = new URL(origin);
      if (parsed.hostname === "0.0.0.0") parsed.hostname = "127.0.0.1";
      else if (parsed.hostname === "[::]" || parsed.hostname === "::") parsed.hostname = "[::1]";
      targetUrl = `${parsed.origin}${ROUTE_PREFIX}/feed`;
    } catch {
      feed.run().catch(() => {});
      return;
    }
    // 必须用原生 fetch 直连回环，不能走 proxyFetch（代理会把本机请求绕出去）。
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(60_000)]);
    globalThis.fetch(targetUrl, { method: "POST", signal })
      .then((res) => res?.body?.cancel?.().catch(() => {}))
      .catch(() => { /* 触发失败等下一周期或面板手动刷新 */ });
  };
  const catalogTick = () => {
    if (stopped) return;
    refreshCatalog().catch(() => {}).then(() => {
      if (stopped || !feed) return;
      clearTimer(feedTriggerTimer);
      const fire = () => { feedTriggerTimer = null; triggerFeed(); };
      if (typeof ctx.timeout === "function") {
        feedTriggerTimer = ctx.timeout(fire, 5_000);
      } else {
        const t = setTimeout(fire, 5_000);
        t.unref?.();
        feedTriggerTimer = t;
      }
    });
  };
  const tierTick = () => { if (!stopped) refreshTier().catch(() => {}); };

  const statusPayload = async () => {
    const snapshot = catalog.snapshot();
    const catalogRefresh = catalog.refreshStatus();
    const mcpStatus = mcp.status();
    // 只取一次：status() 内部会 rollover + 逐项算余额，重复调用既浪费又可能拿到不同瞬时值。
    const budgetStatus = budget.status();
    const auth = await consoleAuth.authState();
    return {
      ...budgetStatus,
      serviceQuotasEnabled: config.serviceQuotas !== false,
      serviceQuotaRetryAt: config.serviceQuotas !== false && serviceQuotaBackoffUntil > Date.now()
        ? serviceQuotaBackoffUntil : null,
      // Harness 权益 MCP 通道状态：面板据此标注每项权益此刻花的是「权益额度」还是「Credits」。
      mcp: mcpStatus,
      // 逐项通道：equity = 走 MCP 扣免费额度；credits = 走模型 API 扣 Credits。
      equityChannels: Object.fromEntries(
        (budget.equitiesState() ?? []).map((state) => [state.key, equityChannel(state.key, mcpStatus)]),
      ),
      chargeSources: Object.fromEntries(
        Object.entries(budgetStatus.chargeLayers ?? {}).map(([key, layer]) => {
          const hasPlanInstance = (budgetStatus.equityCounts ?? []).some((row) => row.key === key);
          if (!hasPlanInstance) return [key, layer];
          return [key, equityChannel(key, mcpStatus) === "credits" ? "credits" : layer];
        }),
      ),
      // 无 Cookie 授权状态（auth 为新契约，relogin 保留兼容前端读取 login 状态）。
      auth,
      relogin: auth.login,
      provider: {
        id: providerId,
        displayName,
        models: snapshot.models.length,
        catalogSource: snapshot.source,
        catalogSyncedAt: snapshot.syncedAt ?? null,
        // 目录/探测的失败原因要能看见：探测被掐断时 source 仍是 "live"（目录确实拉到了），
        // 只有 lastError 里的 probe-incomplete 痕迹能说明「规格是保守推断出来的」。
        catalogError: catalog.lastError ?? null,
        // 探测是否还在后台跑：面板据此显示「规格探测中」，而不是让用户以为卡住了。
        probing: catalogRefresh.probing,
        // 面板要能看出「这把 key 到底落在哪个站点」，否则跨境 401 时无从排查。
        endpoint: route.endpoint,
        site: siteState.site,
        siteReason: siteState.reason,
        requestTimeoutMs: adapter.requestTimeoutMs,
      },
      // 统一刷新状态：排队/探测中/完成、探测进度与真实探测请求次数。
      catalogRefresh,
      // 观察模式状态：registerProvider=false 时聊天不经过本插件，计数来自 session/event 旁路。
      observe: { registerProvider, watchedProviders: [...watched] },
      // 目录补货状态：lastAdded/lastError/seenCount 供面板与排查。
      feed: feed ? feed.status() : { enabled: false },
    };
  };

  // —— 资源全部挂 ctx.effect：清理函数由 Cordis 在 fiber dispose 时执行（热切换不泄漏）。——

  if (registerProvider) {
    ctx.effect(() => {
      const handle = ctx.llm.registerAdapter([providerId], adapter);
      return () => {
        try { if (typeof handle === "function") handle(); else handle?.dispose?.(); } catch { /* best effort */ }
      };
    }, "qwen-token-plan-full: adapter");
  }

  // 旁路调用观察器：订阅 session/event（只读事后广播，监听器异常被宿主隔离，绝不反向影响请求）。
  // 聊天走手工 provider（pi-ai）时，adapter 内的计数够不着这些请求，这里补上：
  // - provider 识别首选 assistant/message 内嵌 finish chunk 的 replayState.response.provider
  //   （pi-ai 每条消息都带，插件热重载后会话中途也能立即识别）；
  // - 兜底用 request/context、request/header 跟踪会话当前 provider（覆盖不带 replayState 的适配器）。
  // 只计成功落定的 assistant/message（一次 = 一次 API 调用）；失败 attempt 不计（NO_ADAPTER 等根本没出门）。
  // 会话恢复/重放不发 session/event，不会重复计数；WeakMap 随会话对象回收，无泄漏。
  ctx.effect(() => {
    const providerOfMessage = (event) => {
      // DSH 0.2+/0.3+ 所有适配器（含本插件与中断消息）都会写入 event.data.message.source.provider。
      const fromSource = event?.data?.message?.source?.provider;
      if (typeof fromSource === "string" && fromSource) return fromSource;
      const stream = event?.data?.stream;
      if (!Array.isArray(stream)) return undefined;
      for (const entry of stream) {
        const chunk = entry?.chunk;
        if (chunk?.type === "finish") {
          const p = chunk.replayState?.response?.provider;
          if (typeof p === "string" && p) return p;
        }
      }
      return undefined;
    };
    const onSessionEvent = (session, event) => {
      try {
        const type = event?.type;
        if (type === "request/context") {
          const p = event.data?.provider;
          if (typeof p === "string" && p) sessionProviders.set(session, p);
          return;
        }
        if (type === "request/header") {
          const p = event.data?.header?.config?.provider;
          if (typeof p === "string" && p) sessionProviders.set(session, p);
          return;
        }
        if (type === "assistant/message") {
          const p = providerOfMessage(event) ?? sessionProviders.get(session);
          if (p && watched.has(p)) budget.recordRequest();
        }
      } catch { /* 观察器永不影响会话事件流 */ }
    };
    const off = ctx.on("session/event", onSessionEvent);
    return () => { try { if (typeof off === "function") off(); else ctx.off?.("session/event", onSessionEvent); } catch { /* best effort */ } };
  }, "qwen-token-plan-full: usage observer");

  let siteTask = null;
  let siteResolved = false;
  let siteRetryAfter = 0;
  let siteGen = 0;
  let siteAbort = null;
  // 站点自动判定：启动时并发探测国内站/国际站，命中后把整套 URL 一起换。
  // 判定不出来（无 key / 两站点都不通 / 断网）时保留国内站默认值，插件照常可用。
  const detectOnce = async (gen, signal) => {
    try {
      const result = await detectSite({
        ctx, apiKeyEnv, pluginName: name, fetchImpl: proxyFetch,
        signal, logger: ctx.logger,
      });
      // 严守代际：热换 Key 后旧代际探测晚到不得覆写新站点的 route / adapter / catalog。
      if (stopped || gen !== siteGen) return;
      if (result.probed !== true) {
        // 瞬断/两站均不可达时绝不把已验证的国际站覆写回国内站，保留现有 route/adapter/catalog。
        const keptSite = siteState.site === "intl" || siteState.site === "cn" ? siteState.site : result.site;
        siteState = { site: keptSite, reason: result.reason, probed: false };
        return;
      }
      siteState = { site: result.site, reason: result.reason, probed: true };
      if (result.endpoint === route.endpoint) return;
      // 就地改：media tools 捕获的是这个对象本身，换新对象它们就看不见。
      Object.assign(route, deriveRoute(result.endpoint), explicitChat ? { chatEndpoint: explicitChat } : {});
      adapter.retarget({ endpoint: route.endpoint, chatEndpoint: route.chatEndpoint });
      catalog.retarget(route.modelsUrl);
      ctx.logger?.info?.(`${name}: Token Plan 站点判定为 ${result.site}（${result.reason}），端点已切到 ${route.endpoint}`);
      notifyCatalogUpdated();
      handleQuotaAuthChanged().catch(() => {});
    } catch (error) {
      if (stopped || gen !== siteGen) return;
      const keptSite = siteState.site === "intl" ? "intl" : "cn";
      siteState = { site: keptSite, reason: `判定异常：${error instanceof Error ? error.message : String(error)}`, probed: false };
      ctx.logger?.warn?.(`${name}: 站点自动判定异常，保留当前站点端点（${siteState.reason}）`);
    }
  };
  // 判定成功才固化；失败（断网/超时/两站点都不通）留 null 让下次重试。
  // 失败后的重试冷却：没有它，断网时每个请求都要先白等满 15s 探测预算。30s 与目录刷新同量级。
  const SITE_RETRY_COOLDOWN_MS = 30_000;
  const resolveSite = ({ force = false } = {}) => {
    if (stopped) return Promise.resolve();
    if (force) {
      // 手动刷新或 Key 变更强制重探：解除 siteResolved 固化并绕过冷却；
      // 若此时无在途探测则启动新探测，并发点击仍复用同一个在途 Promise。
      siteResolved = false;
      siteRetryAfter = 0;
    } else {
      if (siteResolved) return Promise.resolve();
      if (Date.now() < siteRetryAfter) return Promise.resolve();
    }
    if (!siteTask) {
      const gen = siteGen;
      const probeAbort = new AbortController();
      siteAbort = probeAbort;
      const probeSig = AbortSignal.any([lifetime.signal, probeAbort.signal]);
      siteTask = detectOnce(gen, probeSig).then(() => {
        if (gen !== siteGen) return;
        // detectOnce 内部已把成功/失败写进 siteState；只有拿到 200 才算判定完成。
        if (siteState.probed) siteResolved = true;
        else siteRetryAfter = Date.now() + SITE_RETRY_COOLDOWN_MS;
      }).catch(() => {
        if (gen !== siteGen) return;
        siteRetryAfter = Date.now() + SITE_RETRY_COOLDOWN_MS;
      }).finally(() => {
        if (gen === siteGen) {
          siteTask = null;
          if (siteAbort === probeAbort) siteAbort = null;
        }
      });
    }
    return siteTask;
  };
  /** 供请求路径用：冷却期内 resolveSite 自己会直接放行，不拿探测预算压住用户这一轮。 */
  const resolveSiteForRequest = () => resolveSite();
  resolveSiteForRequestRef = resolveSiteForRequest;

  // 热换 Key（CN ↔ INTL）后必须重置 siteResolved 并重探站点，否则 siteResolved 永久短路、
  // 跨站持续报不可重试 401 AUTH。
  if (autoEndpoint) {
    ctx.effect(() => {
      if (typeof ctx.on !== "function") return () => {};
      const onCredUpdate = (ref) => {
        if (stopped || String(ref ?? "") !== apiKeyEnv) return;
        siteGen += 1;
        try { siteAbort?.abort(); } catch { /* best effort */ }
        siteAbort = null;
        siteResolved = false;
        siteRetryAfter = 0;
        siteTask = null;
        resolveSite({ force: true }).then(() => {
          if (!stopped) catalogTick();
        }).catch(() => {});
      };
      const off = ctx.on("credentials/reference-updated", onCredUpdate);
      return () => { try { if (typeof off === "function") off(); else ctx.off?.("credentials/reference-updated", onCredUpdate); } catch { /* best effort */ } };
    }, "qwen-token-plan-full: site credential watcher");
  }

  // 站点门控已内置到 QwenTokenPlanAdapter 的 prepareCall() 与 stream()（通过 awaitSite），
  // 保证 DSH 0.3 的 prepareCall 路径与 0.2 的 stream 路径均在首轮请求前完成站点判定。

  // 监听 AK/SK 凭据热更新，立即清缓存并刷新额度面板（清除 AK/SK 且无 OAuth 时同时清旧快照）。
  ctx.effect(() => {
    if (typeof ctx.on !== "function") return () => {};
    const watchedAkRefs = new Set([accessKeyIdEnv, accessKeySecretEnv]);
    const onAkUpdate = (ref) => {
      if (stopped || !watchedAkRefs.has(String(ref ?? ""))) return;
      handleQuotaAuthChanged({ resetSnapshots: true }).catch(() => {});
    };
    const off = ctx.on("credentials/reference-updated", onAkUpdate);
    return () => { try { if (typeof off === "function") off(); else ctx.off?.("credentials/reference-updated", onAkUpdate); } catch { /* best effort */ } };
  }, "qwen-token-plan-full: aksk credential watcher");

  if (config.mediaTools !== false) {
    const imageModels = Array.isArray(config.imageModels) && config.imageModels.length
      ? config.imageModels.map(String) : DEFAULT_IMAGE_MODELS;
    const videoModels = Array.isArray(config.videoModels) && config.videoModels.length
      ? config.videoModels.map(String) : DEFAULT_VIDEO_MODELS;
    const registerMediaOn = (targetCtx) => {
      targetCtx.effect(() => {
        const toolsSvc = targetCtx.get?.("tools") ?? targetCtx.tools;
        if (typeof toolsSvc?.include !== "function" && typeof toolsSvc?.register !== "function") return () => {};
        const disposeTools = registerMediaTools(targetCtx, {
          apiKeyEnv, bailianApiKeyEnv, pluginName: name, route,
          // 媒体工具自己发请求，绕过 adapter.stream 的门控；观察-only 时更是唯一出口。
          awaitSite: autoEndpoint ? resolveSiteForRequest : undefined,
          imageModels, videoModels,
          defaultImageModel: String(config.defaultImageModel || imageModels[0]),
          defaultVideoModel: String(config.defaultVideoModel || videoModels[0]),
          providerId, acceptProviders: watchedProviders, fetchImpl: proxyFetch,
          logger: ctx.logger,
          budget,
          // 生图双通道：权益额度还有且 MCP 连通就走 MCP（扣权益），否则回落模型 API（扣 Credits）。
          mcp,
        });
        return () => { try { disposeTools(); } catch { /* best effort */ } };
      }, "qwen-token-plan-full: media tools");
    };
    if (typeof ctx.inject === "function") {
      ctx.inject(["tools"], (innerCtx) => registerMediaOn(innerCtx));
    } else {
      registerMediaOn(ctx);
    }
  }

  // MCP 权益通道的生命周期交给 Cordis：热切换/卸载时撤 guard、摘服务，不留悬挂工具。
  ctx.effect(() => () => { try { mcp.dispose(); } catch { /* best effort */ } },
    "qwen-token-plan-full: equity mcp");

  // 面板数据路由：GET status / POST refresh / POST login(±cancel)（仅同源）。
  // 通过 ctx.inject(["webServer"], ...) 可选依赖注入：headless/CLI/ACP 等无 webServer
  // 的 profile 不会阻塞整个 LLM provider 的激活。
  const registerStatusRouteOn = (targetCtx) => {
    targetCtx.effect(() => {
      const server = targetCtx.get?.("webServer");
      if (server === undefined || typeof server.register !== "function") return () => {};
      try {
        // 所有分支（含 404/405）都必须先过守卫：DSH 的 prefix 路由不做任何鉴权，
        // 不在这里拦就等于把面板数据与登录操作暴露给任意网页（见 route-guard.js）。
        const trusted = trustedRouteRequestFor(server);
        const handle = server.register({
          kind: "prefix",
          path: ROUTE_PREFIX,
          async handler(req, res) {
            if (!trusted(req)) return json(res, 403, { error: "forbidden" });
            let sub = "";
            let parsedUrl = null;
            try {
              parsedUrl = new URL(req.url ?? "/", "http://localhost");
              sub = parsedUrl.pathname.slice(ROUTE_PREFIX.length).replace(/^\/+/, "");
            } catch { /* keep "" */ }
            if (req.method === "GET" && (sub === "" || sub === "status")) {
              return json(res, 200, await statusPayload());
            }
            if (req.method === "POST" && sub === "refresh") {
              if (autoEndpoint) await resolveSite({ force: true });
              const incomplete = String(catalog.lastError ?? "").includes("probe-incomplete");
              const forceReprobe = parsedUrl?.searchParams?.get("reprobe") === "1";
              const catalogTask = refreshCatalog({ reprobe: forceReprobe, refreshDocs: incomplete, foreground: true });
              const catalogThenFeed = feed ? catalogTask.catch(() => {}).then(() => feed.run()) : catalogTask;
              const [tier, models, equities] = await Promise.allSettled([refreshTier(), catalogThenFeed, refreshEquities()]);
              const status = await statusPayload();
              const refreshFailed = [];
              const refreshErrors = {};
              if (tier.value !== true) refreshFailed.push("plan");
              const quotaErrors = equities.status === "rejected"
                ? { equities: errorText(equities.reason) }
                : (equities.value && typeof equities.value === "object" ? equities.value : {});
              for (const key of ["equities", "serviceQuotas"]) {
                if (key === "serviceQuotas" && config.serviceQuotas === false) continue;
                if (!quotaErrors[key]) continue;
                refreshFailed.push(key);
                refreshErrors[key] = quotaErrors[key];
              }
              if (models.status === "rejected" || (!status.provider.probing && status.provider.catalogError)) {
                refreshFailed.push("models");
              }
              return json(res, 200, { ...status, refreshFailed, refreshErrors });
            }
            if (req.method === "POST" && sub === "feed") {
              if (!feed) return json(res, 404, { error: "feed disabled" });
              const r = await feed.run();
              return json(res, 200, { ...(await statusPayload()), feedResult: r });
            }
            // 面板「授权登录」：启动阿里云官方 OAuth 2.0 PKCE 授权（不依赖 Chrome 扩展，不读 Cookie）。
            if (req.method === "POST" && sub === "login") {
              const r = await consoleAuth.start({ openBrowser: true });
              return json(res, r.ok ? 200 : 502, { ...(await statusPayload()), login: r });
            }
            if (req.method === "POST" && sub === "login/cancel") {
              consoleAuth.cancel("用户取消了授权");
              return json(res, 200, await statusPayload());
            }
            if (req.method === "POST" && sub === "logout") {
              const gen = ++quotaRefreshGen;
              serviceQuotaBackoffUntil = 0;
              consoleAuth.logout();
              const authNow = await consoleAuth.authState();
              if (gen !== quotaRefreshGen) return json(res, 200, await statusPayload());
              if (authNow.mode === "none") {
                const cleared = await budget.clearRemoteSnapshots();
                if (!cleared) return json(res, 500, { error: "已退出授权，但未能清除本地额度缓存" });
                if (gen !== quotaRefreshGen) return json(res, 200, await statusPayload());
                budget.setTierFallback("已退出阿里云 OAuth 授权");
                mcp.refresh();
              } else {
                await Promise.allSettled([refreshTier(), refreshEquities()]);
              }
              return json(res, 200, await statusPayload());
            }
            if (sub === "credentials") {
              return await handleCredentialRoute({
                req,
                res,
                url: parsedUrl,
                ctx,
                pluginName: name,
                logger: ctx.logger,
                entries: [
                  { id: "primary", ref: apiKeyEnv, required: true, kind: "token-plan" },
                  { id: "bailian-mcp", ref: bailianApiKeyEnv, required: false, kind: "bailian-mcp" },
                  { id: "aliyun-ak", ref: accessKeyIdEnv, required: false, kind: "aliyun-ak" },
                  { id: "aliyun-sk", ref: accessKeySecretEnv, required: false, kind: "aliyun-sk" },
                ],
                onChanged(ref) {
                  if (stopped) return;
                  if (ref === apiKeyEnv) {
                    if (!autoEndpoint) catalogTick();
                    else if (typeof ctx.on !== "function") {
                      resolveSite({ force: true }).then(() => { if (!stopped) catalogTick(); }).catch(() => {});
                    }
                  }
                  if (ref === bailianApiKeyEnv) {
                    mcp.rearm?.();
                  }
                  if (ref === accessKeyIdEnv || ref === accessKeySecretEnv) {
                    handleQuotaAuthChanged({ resetSnapshots: true }).catch(() => {});
                  }
                },
              });
            }
            return json(res, 404, { error: "not found" });
          },
        });
        return typeof handle === "function" ? handle : () => { try { handle?.dispose?.(); } catch { /* best effort */ } };
      } catch (error) {
        ctx.logger?.warn?.(`${name}: 状态路由注册失败（${error instanceof Error ? error.message : String(error)}）`);
        return () => {};
      }
    }, "qwen-token-plan-full: status route");
  };
  if (typeof ctx.inject === "function") {
    ctx.inject(["webServer"], (innerCtx) => registerStatusRouteOn(innerCtx));
  } else {
    registerStatusRouteOn(ctx);
  }

  ctx.effect(() => {
    // 先定站点再拉目录：否则第一次目录刷新会打到旧站点，白跑一趟还可能覆盖成错目录。
    // 不 await 整个 effect：那会把三个定时器的注册也推迟到探测之后（cordis 异步 effect 语义）。
    if (autoEndpoint) {
      resolveSite().then(() => {
        if (stopped) return;
        catalogTick();
        tierTick();
        refreshEquities().catch(() => {});
      }).catch(() => {});
    } else {
      catalogTick();
      tierTick();
      refreshEquities().catch(() => {});
    }
    const catalogTimer = makeTimer(catalogTick, refreshMinutes * 60_000);
    const tierTimer = makeTimer(tierTick, tierRefreshHours * 3_600_000);
    const equityTimer = makeTimer(() => { if (!stopped) refreshEquities().catch(() => {}); }, EQUITY_REFRESH_MS);
    return () => {
      stopped = true;
      try { siteAbort?.abort(); } catch { /* best effort */ }
      lifetime.abort();
      consoleAuth.dispose();
      Promise.resolve(proxyFetch.close?.()).catch(() => {});
      clearTimer(catalogTimer);
      clearTimer(tierTimer);
      clearTimer(equityTimer);
      clearTimer(tierRetryTimer);
      tierRetryTimer = null;
      clearTimer(feedTriggerTimer);
      feedTriggerTimer = null;
    };
  }, "qwen-token-plan-full: timers");

  // 启动日志里的 MCP 一行：只说「有没有 Key」这个此刻确定的事实。
  // 挂/摘是异步的（要等凭据解析），这里不报服务数，免得日志与真实状态打架。
  const mcpBoot = mcp.status();
  const bailianRef = bailianApiKeyEnv;
  const mcpBootText = !mcpBoot.enabled
    ? (mcpBoot.reason === "no-manager" ? "关闭（宿主无 mcpManager）" : "关闭")
    : (mcpBoot.keyPresent ? `已配 Key（${bailianRef}），按余额挂/摘` : `待配 Key（${bailianRef}），当前仍走模型 API 扣 Credits`);

  ctx.logger?.info?.(
    `${name}: ${registerProvider ? `已注册 provider "${providerId}"` : "观察-only（未注册 provider）"}` +
    `（Responses=${route.endpoint}；Chat=${route.chatEndpoint}；` +
    `站点 ${autoEndpoint ? "自动判定中" : "手动指定"}；空闲超时 ${adapter.requestTimeoutMs}ms；` +
    `内置工具 ${harnessMode.mode}；权益预算 ${budget.enabled ? "开启（等级自动上限）" : "关闭"}；` +
    `权益 MCP ${mcpBootText}；额度显示 ${config.serviceQuotas === false ? "仅 Token Plan 权益" : "服务自带额度 + Token Plan 权益（两层）"}；` +
    `媒体工具 ${config.mediaTools === false ? "关闭" : "开启"}；调用观察 ${[...watched].join("/")}；` +
    `目录补货 ${feed ? `开启 → ${String(config.feedProvider || "qwentokenplan")}${config.feedReasoning === false ? "（不含档位）" : ""}` : "关闭"}；目录每 ${refreshMinutes} 分钟刷新；` +
    `套餐每 ${tierRefreshHours} 小时刷新；额度鉴权支持阿里云 OAuth 2.0 自动续期或 AK/SK 免 Cookie 直连）`,
  );
}

apply.inject = inject;
apply.Config = Config;
export default apply;

import { LlmAdapter, LlmError, attributionHeaders, resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import { buildRequestBody } from "./content.js";
import { buildChatRequestBody, chatToDshChunks } from "./chat.js";
import { responsesToDshChunks } from "./responses-sse.js";
import {
  selectHarnessTools,
  describeHarnessTools,
  shouldSuppressToolsForPurpose,
  derivePromptCacheKey,
  isUnsupportedPromptCacheKeyError,
} from "./harness.js";
import {
  buildImageRequestPricing,
  computeImageRequestTarget,
  resolveImagePolicy,
} from "./image-policy.js";
import { filterMcpShadowedBuiltins } from "./mcp-equity.js";
import { httpFailure, retryAfterMs } from "./errors.js";
import { resolveApiKey } from "./apikey.js";
import { DEFAULT_REQUEST_TIMEOUT_MS, requestDeadline, classifyFetchError } from "./timeout.js";

const EFFORT_NAMES = Object.freeze({
  none: "关闭", minimal: "最小", low: "低", medium: "中", high: "高", xhigh: "超高", max: "最大",
});

function reasoningInfo(model) {
  const ids = model.reasoningEfforts ?? (model.reasoning ? ["low", "medium", "xhigh"] : []);
  if (!ids.length) return undefined;
  return {
    efforts: ids.map((id) => ({ id, name: EFFORT_NAMES[id] ?? String(id) })),
    ...(model.defaultReasoningEffort ? { defaultEffort: model.defaultReasoningEffort } : {}),
  };
}

function formatContextTag(contextWindow) {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return "";
  if (contextWindow >= 980_000) return `${Math.round(contextWindow / 100_000) / 10 === 10 ? "1M" : `${Math.round(contextWindow / 1_000_000 * 10) / 10}M`}`;
  if (contextWindow >= 1024) return `${Math.round(contextWindow / 1024)}K`;
  return String(contextWindow);
}

function modelBadge(model) {
  if (model.id === "auto") return { text: { en: "Auto", zh: "智能路由" }, tone: "info" };
  if ((model.harnessTools?.length ?? 0) >= 3) return { text: { en: "Tools", zh: "全能" }, tone: "info" };
  if ((model.input ?? []).includes("image")) return { text: { en: "Vision", zh: "视觉" }, tone: "neutral" };
  return undefined;
}

function displayModel(provider, model, { includeBadge = false } = {}) {
  const parts = [];
  const ctxTag = formatContextTag(model.contextWindow);
  if (ctxTag) parts.push(ctxTag);
  if ((model.input ?? []).includes("image")) parts.push("视觉");
  parts.push(model.transport === "chat" ? "Chat" : "Responses");
  parts.push(describeHarnessTools(model.harnessTools));
  const badge = includeBadge ? modelBadge(model) : undefined;
  return {
    provider,
    id: model.id,
    name: model.name || model.id,
    description: parts.join(" · "),
    inputModalities: [...(model.input ?? ["text"])],
    ...(badge ? { badge } : {}),
  };
}

/**
 * Qwen Token Plan（个人版）适配器：
 * - 千问/DeepSeek 系走 Responses API（服务端内置工具、图片输入、推理档位）
 * - GLM 系走 OpenAI Chat Completions（enable_thinking + reasoning_effort）
 * - 目录由 DynamicCatalog 提供（出厂快照 + 线上 /v1/models 动态合并）
 */
export class QwenTokenPlanAdapter extends LlmAdapter {
  #ctx;
  #catalog;
  #fetch;
  #budget;
  #mcp;
  #awaitSite;
  #imagePolicy;
  #promptCacheKeyEnabled;
  #unsupportedCacheKeyRoutes = new Set();
  providerId;
  displayName;
  apiKeyEnv;
  endpoint;
  chatEndpoint;
  harnessMode;
  pluginName;
  requestTimeoutMs;
  #retryPolicy;

  constructor({ ctx, catalog, providerId, displayName, apiKeyEnv, endpoint, chatEndpoint, harnessMode, pluginName, budget, mcp, requestTimeoutMs, retryPolicy, awaitSite, imagePolicy, promptCacheKey = true, fetchImpl = globalThis.fetch }) {
    super();
    this.#ctx = ctx;
    this.#catalog = catalog;
    this.#fetch = fetchImpl;
    this.#budget = budget;
    // Harness 权益 MCP 通道（可选）：它接管的能力必须从内置工具声明里摘掉，
    // 否则模型会优先用服务端内置工具 —— 那条路只扣 Credits、权益永远不动。
    this.#mcp = mcp;
    this.#awaitSite = typeof awaitSite === "function" ? awaitSite : null;
    this.#imagePolicy = resolveImagePolicy(imagePolicy);
    this.#promptCacheKeyEnabled = promptCacheKey !== false;
    this.providerId = providerId;
    this.displayName = displayName;
    this.apiKeyEnv = apiKeyEnv;
    this.endpoint = endpoint;
    this.chatEndpoint = chatEndpoint ?? endpoint.replace(/\/responses\/?$/, "/chat/completions");
    this.harnessMode = harnessMode;
    this.pluginName = pluginName;
    // 单次请求超时（覆盖到「拿到响应头」为止，见 lib/timeout.js 的背景说明）：
    // 不自己设超时就会一直等 undici 的 300 秒兜底，表现为「突然卡 5 分钟」。
    this.requestTimeoutMs = Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
      ? requestTimeoutMs : DEFAULT_REQUEST_TIMEOUT_MS;
    // 用 DSH 自己的解析器归一化（补齐缺省项、校验非法值），保证交给宿主的形状与
    // 宿主默认策略一致。不传时返回 undefined，让宿主用它自己的默认值。
    this.#retryPolicy = retryPolicy === undefined
      ? undefined
      : resolveRetryPolicy(retryPolicy, `${pluginName}: provider "${providerId}" retryPolicy`);
  }

  providerInfo(provider) {
    return { id: provider, name: this.displayName };
  }

  /**
   * DSH 在 registerAdapter() 那一刻读取并快照本策略（dsh-llm 的 prepareRoutes）：
   * 之后改这个方法的返回值不会生效，必须走 handle.replace()。
   */
  providerRetryPolicy(_provider) {
    return this.#retryPolicy;
  }

  /** DSH 0.3：声明每张请求图片的缩放目标尺寸与字节上限（防止 Retina 截图撑爆视觉 Token）。 */
  imageRequestTarget(_provider, _model, image) {
    return computeImageRequestTarget(image, this.#imagePolicy);
  }

  /** DSH 0.3：同步向 token-meter 报告精确的视觉 Token 估算与占位文本。 */
  imageRequestPricing(_provider, modelId) {
    const model = this.#catalog.find(modelId);
    const attachments = this.#ctx.get?.("attachments");
    const fsSvc = this.#ctx.get?.("fs");
    const mapHostPath = typeof fsSvc?.processPathFromHostPath === "function"
      ? (p) => fsSvc.processPathFromHostPath(p)
      : undefined;
    return buildImageRequestPricing({ model, attachments, mapHostPath, policy: this.#imagePolicy });
  }

  /**
   * 换站点用：整套 URL 一起改，不允许只改其中一个（半切换会让 Chat 路由打到旧地域）。
   * 重试策略不跟着变，所以不需要 handle.replace()（那是策略变化才需要的）。
   */
  retarget({ endpoint, chatEndpoint }) {
    this.endpoint = endpoint;
    this.chatEndpoint = chatEndpoint ?? endpoint.replace(/\/responses\/?$/, "/chat/completions");
  }

  async listModels() {
    return this.#catalog.snapshot().models.map((model) => displayModel(this.providerId, model, { includeBadge: true }));
  }

  #resolveModelSync(provider, modelId, catalogModel, hasCatalogModel = false) {
    const model = hasCatalogModel ? catalogModel : this.#catalog.find(modelId);
    if (!model) {
      return {
        provider, id: modelId, name: modelId,
        description: "未出现在当前目录中；可尝试调用，但不注入内置工具",
        inputModalities: ["text"],
        systemPromptUpdate: "in-history",
      };
    }
    const reasoning = reasoningInfo(model);
    return {
      ...displayModel(provider, model, { includeBadge: false }),
      systemPromptUpdate: "in-history",
      ...(Number.isFinite(model.contextWindow) ? { context: { contextWindow: model.contextWindow } } : {}),
      ...(Number.isFinite(model.maxTokens) ? { defaultMaxTokens: model.maxTokens } : {}),
      ...(reasoning ? { reasoning } : {}),
    };
  }

  async resolveModel(provider, modelId) {
    return this.#resolveModelSync(provider, modelId);
  }

  /** DSH 0.3：将模型元数据与本次调用使用的站点/端点快照原子绑定，避免站点切换或目录刷新跨步漂移。 */
  async prepareCall(provider, modelId, _signal) {
    if (this.#awaitSite) await this.#awaitSite();
    const snapshot = {
      endpoint: this.endpoint,
      chatEndpoint: this.chatEndpoint,
      catalogModel: this.#catalog.find(modelId),
    };
    return {
      model: this.#resolveModelSync(provider, modelId, snapshot.catalogModel, true),
      stream: (options) => (this.stream === QwenTokenPlanAdapter.prototype.stream
        ? this.#streamWithSnapshot(options, snapshot)
        : this.stream(options)),
    };
  }

  async *stream(options) {
    if (this.#awaitSite) await this.#awaitSite();
    yield* this.#streamWithSnapshot(options, {
      endpoint: this.endpoint,
      chatEndpoint: this.chatEndpoint,
      catalogModel: this.#catalog.find(options.model),
    });
  }

  async *#streamWithSnapshot(options, snapshot) {
    const catalogModel = snapshot ? snapshot.catalogModel : this.#catalog.find(options.model);
    const model = catalogModel ?? {
      id: options.model, reasoning: false, input: ["text"],
      maxTokens: options.maxTokens ?? 16384, harnessTools: [],
    };
    const useChat = model.transport === "chat";
    const suppressBuiltins = useChat || shouldSuppressToolsForPurpose(options);
    let harnessTools = suppressBuiltins ? [] : selectHarnessTools(model.harnessTools, this.harnessMode);
    // MCP 权益通道已接管的能力：不再声明服务端内置工具。
    // 两者同时在场时模型会优先用内置工具（服务端执行、走模型 API 扣 Credits），
    // 权益余额永远不动 —— 正是本次要修的错位。只摘**真正连通**的服务对应能力，
    // MCP 连不上时内置工具照常声明，不会把搜索/抓取整个弄丢。
    if (harnessTools.length && this.#mcp) {
      const { tools: kept } = filterMcpShadowedBuiltins(harnessTools, this.#mcp, options.tools);
      harnessTools = kept;
    }
    // 权益预算：按「官方周期配额 − 本周期返回/调用次数」逐项过滤，
    // 额度耗尽的权益不再声明对应工具（其余权益与模型调用、本地工具不受影响）。
    if (harnessTools.length && this.#budget) {
      const { tools: kept, dropped } = this.#budget.filterTools(harnessTools);
      if (dropped.length) {
        harnessTools = kept;
        this.#budget.noteSuppression({ dropped, until: this.#budget.status().usage.periodAnchor });
      }
    }
    const url = useChat ? snapshot.chatEndpoint : snapshot.endpoint;
    const routeName = `${this.displayName}（${useChat ? "Chat" : "Responses"}）`;
    const key = await resolveApiKey(this.#ctx, this.apiKeyEnv, this.pluginName);
    const attachments = this.#ctx.get?.("attachments");
    const fsSvc = this.#ctx.get?.("fs");
    const mapHostPath = typeof fsSvc?.processPathFromHostPath === "function"
      ? (p) => fsSvc.processPathFromHostPath(p)
      : undefined;
    const cacheRouteKey = `${url}\0${model.id}`;
    const promptCacheKey = this.#promptCacheKeyEnabled && !this.#unsupportedCacheKeyRoutes.has(cacheRouteKey)
      ? derivePromptCacheKey(options.sessionId, `dsh-${this.providerId}`)
      : undefined;
    const extra = { imagePolicy: this.#imagePolicy, promptCacheKey };
    const body = useChat
      ? await buildChatRequestBody(options, model, attachments, mapHostPath, extra)
      : await buildRequestBody(options, model, attachments, harnessTools, mapHostPath, extra);

    // 显式超时 + 可重试错误码：undici 默认 headersTimeout/bodyTimeout 都是 300 秒，
    // 不自己设超时就会「突然卡 5 分钟后报 fetch failed」；而原先的 NETWORK 码不在
    // DSH 的 DEFAULT_RETRYABLE_CODES（EMPTY_RESPONSE/RATE_LIMIT/SERVER/TIMEOUT/TRANSPORT）
    // 里，网络抖动一次就终结本轮。两者一起修。
    // 超时同样要覆盖 SSE body 读取阶段，而不只是「拿到响应头」：
    // fetch() 拿到头就 resolve，真正的数据还在后面一点点流；只在头阶段设超时，
    // body 卡住时仍会退回 undici 的 300 秒兜底（正是本插件要修的场景）。
    // 所以 deadline.dispose() 放到包住整个流的 try/finally。
    const deadline = requestDeadline(options.signal, this.requestTimeoutMs);
    try {
      const postOnce = async (payload) => {
        try {
          return await this.#fetch(url, {
            method: "POST",
            headers: {
              ...attributionHeaders(),
              Authorization: `Bearer ${key}`,
              "Content-Type": "application/json",
              Accept: "text/event-stream",
            },
            body: JSON.stringify(payload),
            signal: deadline.signal,
          });
        } catch (error) {
          const failure = classifyFetchError(error, {
            externalAborted: Boolean(options.signal?.aborted),
            timedOut: deadline.timedOut(),
            timeoutMs: this.requestTimeoutMs,
          });
          throw new LlmError(`${routeName} ${failure.message}`, failure.code, { cause: failure.cause });
        }
      };

      let response = await postOnce(body);
      deadline.touch();
      if (!response.ok) {
        let text = await response.text().catch(() => "");
        // 若网关/具体模型明确不识别 prompt_cache_key，记住该路由并无感降级重试一次，
        // 绝不因缓存亲和字段导致用户对话报错。
        if (body.prompt_cache_key && isUnsupportedPromptCacheKeyError(response.status, text)) {
          if (this.#unsupportedCacheKeyRoutes.size < 256) this.#unsupportedCacheKeyRoutes.add(cacheRouteKey);
          this.#ctx.logger?.info?.(`${this.pluginName}: 模型 ${model.id} 不接受 prompt_cache_key，已自动降级重发`);
          const fallbackBody = { ...body };
          delete fallbackBody.prompt_cache_key;
          deadline.touch();
          response = await postOnce(fallbackBody);
          deadline.touch();
          if (!response.ok) text = await response.text().catch(() => "");
        }
        if (!response.ok) {
          const code = httpFailure(response.status, text);
          const retryMs = retryAfterMs(response.headers);
          throw new LlmError(
            `${routeName} API 返回 HTTP ${response.status}${text ? `：${text.slice(0, 600)}` : ""}`,
            code,
            { status: response.status, ...(retryMs ? { providerRetryAfterMs: retryMs } : {}) },
          );
        }
      }
    if (!response.body) throw new LlmError(`${routeName} API 没有返回响应流`, "PROVIDER_ERROR", { status: response.status });

    // 声明了服务端内置工具时，工具调用块等末尾的活动文本之后再发，
    // 避免 assistant 留下 [文本…, tool-call, 文本] 的块序污染历史。
    //
    // 解析器传**融合信号**（外部取消 + 空闲超时）：只传 options.signal 的话，
    // 超时到点只会取消 undici 的 body，解析器自己的 signal 检查看不到。
    const streamSignal = deadline.signal;
    const onData = () => deadline.touch();
    const source = useChat
      ? chatToDshChunks(response.body, streamSignal, onData)
      : responsesToDshChunks(response.body, streamSignal, (type) => this.#budget?.record(type), {
        deferToolCalls: harnessTools.length > 0,
        onData,
      });
    try {
      for await (const chunk of source) {
        // 每收到一个 chunk 就重置空闲超时：超时语义是「多久没动静算卡死」，
        // 不是「一次请求最多花多久」；不 touch 的话正常长回答（>60s 流式输出）
        // 会被当成超时掐断（2026-11-10 实测复现）。
        deadline.touch();
        // 工具进行中/心跳事件只用于续命（见 responses-sse.js default 分支），
        // 不是内容块，不得泄漏给上层协议。
        if (chunk.type === "heartbeat") continue;
        yield chunk;
      }
    } catch (error) {
      // 解析器把「信号中止」统一报成 ABORTED，但它看到的是融合信号：
      // 只有外部取消才是真 ABORTED，超时中断的要改报 TIMEOUT（且可重试）。
      if (error instanceof LlmError) {
        if (error.code === "ABORTED" && deadline.timedOut() && !options.signal?.aborted) {
          throw new LlmError(`${routeName} 请求超时：等待响应超过 ${this.requestTimeoutMs}ms 没有新数据`, "TIMEOUT", { cause: error });
        }
        throw error;
      }
      const failure = classifyFetchError(error, {
        externalAborted: Boolean(options.signal?.aborted),
        timedOut: deadline.timedOut(),
        timeoutMs: this.requestTimeoutMs,
      });
      throw new LlmError(`${routeName} ${failure.message}`, failure.code, { cause: failure.cause });
    }
    } finally {
      deadline.dispose();
    }
  }
}

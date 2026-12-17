import { LlmError, ToolCallId } from "@deepseek-ai/dsh-llm";
import { sanitizeText, formatOffloadedImage } from "./content.js";
import {
  formatRequestImageHandle,
  imageAttachmentKey,
  prepareRequestImages,
} from "./image-policy.js";
import { iterateSse } from "./responses-sse.js";
import { failure, streamFailureCode } from "./errors.js";
import { resolveReasoningEffort } from "./harness.js";

function wrapSystemReminder(text) {
  const escaped = sanitizeText(text).replaceAll("</system-reminder>", "<\\/system-reminder>");
  return `<system-reminder>\n${escaped}\n</system-reminder>`;
}

function projectAssistantImage(block, attachments, mapHostPath) {
  if (block.offloaded === true) return formatOffloadedImage(block, attachments, mapHostPath);
  let hostPath;
  try { hostPath = attachments?.imageHostPath?.(block.attachment); } catch { hostPath = undefined; }
  if (hostPath && typeof mapHostPath === "function") {
    try { hostPath = mapHostPath(hostPath); } catch { /* keep hostPath */ }
  }
  return hostPath ? `[生成的图片：${hostPath}]` : "[生成的图片]";
}

function contentBlocks(blocks, { versions, attachments, mapHostPath, allowImages = true, emptyText = "" } = {}) {
  const parts = [];
  let hasLiveImage = false;
  for (const block of blocks ?? []) {
    if (block.type === "text" || block.type === "reasoning") {
      const sanitized = sanitizeText(block.text);
      if (sanitized !== "") parts.push({ type: "text", text: sanitized });
    } else if (block.type === "image") {
      if (block.offloaded === true) {
        parts.push({ type: "text", text: sanitizeText(formatOffloadedImage(block, attachments, mapHostPath)) });
      } else if (!allowImages) {
        throw new LlmError("GLM Chat 路线不支持在此角色携带图片输入", "UNSUPPORTED_CONTENT");
      } else {
        const version = versions?.get(imageAttachmentKey(block.attachment));
        if (!version) throw new LlmError("GLM Chat 图片预处理缺失", "UNSUPPORTED_CONTENT");
        const handle = formatRequestImageHandle(block.attachment, version, attachments, mapHostPath);
        if (handle) parts.push({ type: "text", text: sanitizeText(handle) });
        parts.push({
          type: "image_url",
          image_url: { url: `data:${version.mediaType};base64,${Buffer.from(version.data).toString("base64")}` },
        });
        hasLiveImage = true;
      }
    } else if (block.type !== "tool-call" && block.type !== "tool-result"
      && block.type !== "tool-addition" && block.type !== "tool-removal" && block.type !== "file") {
      throw new LlmError(`GLM Chat 路线不支持内容类型 ${block.type}`, "UNSUPPORTED_CONTENT");
    }
  }
  if (hasLiveImage) return parts;
  return parts.map((p) => p.text).join("") || emptyText;
}

function assistantMessage(message, attachments, mapHostPath, keepReasoning = true) {
  const reasoning = [];
  const contentParts = [];
  const toolCalls = [];
  for (const block of message.content ?? []) {
    if (block.type === "reasoning") {
      if (keepReasoning) reasoning.push(sanitizeText(block.text));
    } else if (block.type === "text") {
      contentParts.push(sanitizeText(block.text));
    } else if (block.type === "image") {
      contentParts.push(sanitizeText(projectAssistantImage(block, attachments, mapHostPath)));
    } else if (block.type === "tool-call") {
      toolCalls.push({
        id: String(block.id),
        type: "function",
        function: { name: block.name, arguments: sanitizeText(block.arguments || "{}") },
      });
    } else if (block.type === "file") {
      // assistant 侧文件块无需重放，跳过。
    } else {
      throw new LlmError(`GLM Chat assistant 历史不支持内容类型 ${block.type}`, "UNSUPPORTED_CONTENT");
    }
  }
  const reasoningText = reasoning.join("");
  return {
    role: "assistant",
    content: contentParts.join(""),
    ...(reasoningText ? { reasoning_content: reasoningText } : {}),
    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
  };
}

/** 定位最后一条真正携带用户输入的消息下标：此前已完成轮次的旧 reasoning_content 无需重放，省去大量历史思考 Token。 */
function lastRealUserIndex(messages) {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role !== "user") continue;
    const blocks = msg.content ?? [];
    const hasOrdinary = blocks.some((b) =>
      b?.type === "text" || b?.type === "image" || b?.type === "file");
    if (hasOrdinary || blocks.length === 0) return i;
  }
  return -1;
}

async function chatMessages(options, model, attachments, mapHostPath, imagePolicy) {
  const rawMessages = options.messages ?? [];
  const versions = await prepareRequestImages(rawMessages, {
    model, attachments, signal: options.signal, policy: imagePolicy, routeLabel: "GLM Chat",
  });
  const messages = [];
  const activeTurnStart = lastRealUserIndex(rawMessages);
  if (options.system) messages.push({ role: "system", content: sanitizeText(options.system) });
  let seenConversationTurn = false;
  for (let idx = 0; idx < rawMessages.length; idx += 1) {
    const message = rawMessages[idx];
    if (message.role === "system" || message.role === "developer") {
      const text = contentBlocks(message.content, { versions, attachments, mapHostPath, allowImages: false, emptyText: "" });
      if (text !== "") {
        if (seenConversationTurn) {
          messages.push({ role: "user", content: wrapSystemReminder(text) });
        } else {
          messages.push({ role: "system", content: text });
        }
      } else if (message.role === "system" && !seenConversationTurn) {
        messages.push({ role: "system", content: "" });
      }
      continue;
    }
    seenConversationTurn = true;
    if (message.role === "assistant") {
      // 仅保留当前活跃轮次（最后一条用户消息之后、工具调用链内）的 reasoning_content；
      // 之前已完成轮次的思维链不再重复上送，大幅降低长对话输入 Token。
      const keepReasoning = activeTurnStart < 0 || idx > activeTurnStart;
      messages.push(assistantMessage(message, attachments, mapHostPath, keepReasoning));
      continue;
    }
    if (message.role === "tool") {
      // dsh-llm 0.2.x/0.3.x：工具结果是独立消息 ToolResultMessage{role:"tool",toolCallId}。
      messages.push({
        role: "tool",
        tool_call_id: String(message.toolCallId),
        content: contentBlocks(message.content, {
          versions, attachments, mapHostPath, allowImages: true,
          emptyText: message.isError ? "(工具执行失败且没有输出)" : "(工具没有输出)",
        }),
      });
      continue;
    }
    const ordinary = (message.content ?? []).filter((block) => block.type !== "tool-result");
    const results = (message.content ?? []).filter((block) => block.type === "tool-result");
    // OpenAI Chat Completions 要求 role:"tool" 紧跟上一条带 tool_calls 的 assistant 消息之后，
    // 不能先插一条 role:"user"（尤其是空串）。先推工具结果，再仅在存在非空正文（或无工具结果）时推 user。
    for (const result of results) {
      // dsh-llm 0.1.x 兼容形状：工具结果内嵌在 user 消息里。
      messages.push({
        role: "tool",
        tool_call_id: String(result.toolCallId),
        content: contentBlocks(result.content, {
          versions, attachments, mapHostPath, allowImages: true,
          emptyText: result.isError ? "(工具执行失败且没有输出)" : "(工具没有输出)",
        }),
      });
    }
    const userContent = contentBlocks(ordinary, { versions, attachments, mapHostPath, allowImages: true, emptyText: "" });
    const hasContent = Array.isArray(userContent) ? userContent.length > 0 : userContent !== "";
    if (hasContent || (ordinary.length === 0 && results.length === 0)) {
      messages.push({ role: "user", content: userContent });
    }
  }
  return messages;
}

/** GLM 系列使用 OpenAI Chat Completions；其他模型仍由 Responses codec 处理。 */
export async function buildChatRequestBody(options, model, attachments, mapHostPath, extra = {}) {
  const maximum = Number.isFinite(model.maxTokens) ? model.maxTokens : 131072;
  const requested = Number.isFinite(options.maxTokens) ? options.maxTokens : maximum;
  const effort = resolveReasoningEffort(options, model);
  const tools = (options.tools ?? []).map((tool) => ({
    type: "function",
    function: { name: tool.name, description: sanitizeText(tool.description), parameters: tool.parameters },
  }));
  return {
    model: model.id,
    messages: await chatMessages(options, model, attachments, mapHostPath, extra?.imagePolicy),
    stream: true,
    stream_options: { include_usage: true },
    max_completion_tokens: Math.max(1, Math.min(Math.floor(requested), maximum)),
    ...(typeof extra?.promptCacheKey === "string" && extra.promptCacheKey ? { prompt_cache_key: extra.promptCacheKey } : {}),
    ...(effort ? { enable_thinking: effort !== "none", reasoning_effort: effort } : {}),
    ...(tools.length ? { tools, tool_choice: "auto" } : {}),
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
    ...(options.stop?.length ? { stop: options.stop } : {}),
  };
}

function mappedUsage(usage) {
  const totalInput = Number.isFinite(usage?.prompt_tokens) ? usage.prompt_tokens : 0;
  const output = Number.isFinite(usage?.completion_tokens) ? usage.completion_tokens : 0;
  const cacheRead = Number.isFinite(usage?.prompt_tokens_details?.cached_tokens)
    ? usage.prompt_tokens_details.cached_tokens
    : Number.isFinite(usage?.prompt_cache_hit_tokens) ? usage.prompt_cache_hit_tokens : 0;
  const cacheWrite = Number.isFinite(usage?.cache_creation_input_tokens)
    ? usage.cache_creation_input_tokens
    : Number.isFinite(usage?.prompt_tokens_details?.cache_creation_input_tokens)
      ? usage.prompt_tokens_details.cache_creation_input_tokens
      : 0;
  const reasoning = usage?.completion_tokens_details?.reasoning_tokens;
  const total = Number.isFinite(usage?.total_tokens) && usage.total_tokens > 0 && usage.total_tokens >= totalInput + output
    ? usage.total_tokens
    : undefined;
  return {
    inputTokens: Math.max(0, totalInput - cacheRead - cacheWrite),
    outputTokens: output,
    ...(total !== undefined ? { totalTokens: total } : {}),
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
    ...(Number.isFinite(reasoning) && reasoning > 0 ? { reasoningTokens: reasoning } : {}),
  };
}

function mappedFinish(reason) {
  if (reason === "stop") return { kind: "stop" };
  if (reason === "tool_calls" || reason === "function_call") return { kind: "tool-calls" };
  if (reason === "length") return { kind: "max-tokens" };
  if (reason === "content_filter") return { kind: "error", failure: failure("GLM Chat 输出被内容安全策略拦截", "CONTENT_REFUSED") };
  return { kind: "error", failure: failure(`GLM Chat 异常结束：${reason}`, String(reason || "UNKNOWN").toUpperCase()) };
}

function closeBlock(block) {
  if (block.kind === "text") return { type: "text", text: block.text };
  if (block.kind === "reasoning") return { type: "reasoning", text: block.text };
  return { type: "tool-call", id: toolCallId(block), name: block.name || "", arguments: block.text || "{}" };
}

function toolCallId(block) {
  return ToolCallId(block.id || block.fallbackId);
}

/** 把 OpenAI Chat Completions SSE 翻译为 DSH StreamChunk。 */
export async function* chatToDshChunks(body, signal, onData) {
  let nextIndex = 0;
  let textBlock;
  let reasoningBlock;
  const toolsByIndex = new Map();
  const toolsById = new Map();
  let lastToolBlock;
  const order = [];
  let finish;
  let usage;
  const open = (kind, extra = {}) => {
    const block = { kind, index: nextIndex++, text: "", ...extra };
    order.push(block);
    return block;
  };

  for await (const chunk of iterateSse(body, signal, onData)) {
    // Q1（2026-11-24 审计）：与 Responses 路线 11-18 的修复同款——流内错误不能写死 400，
    // 否则 rate_limit/server_error 全落 PROVIDER_ERROR，llm-retry 一次都不重试。
    if (chunk?.error) throw new LlmError(`${chunk.error.code ?? "error"}: ${chunk.error.message ?? "GLM Chat 流错误"}`, streamFailureCode(chunk.error));
    for (const choice of chunk?.choices ?? []) {
      const delta = choice.delta ?? {};
      if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
        if (!reasoningBlock) {
          reasoningBlock = open("reasoning");
          yield { type: "block-start", index: reasoningBlock.index, blockType: "reasoning" };
        }
        reasoningBlock.text += delta.reasoning_content;
        yield { type: "reasoning-delta", index: reasoningBlock.index, text: delta.reasoning_content };
      }
      if (typeof delta.content === "string" && delta.content) {
        if (!textBlock) {
          textBlock = open("text");
          yield { type: "block-start", index: textBlock.index, blockType: "text" };
        }
        textBlock.text += delta.content;
        yield { type: "text-delta", index: textBlock.index, text: delta.content };
      }
      for (const call of delta.tool_calls ?? []) {
        const wireIndex = Number.isInteger(call.index) ? call.index : undefined;
        // 空串不是 id：`call.id !== undefined` 与 `== null` 两种写法都会让续片段的
        // id:"" 覆盖真 id，tool_result 就对不上上游那条调用了（审计 Q13）。
        const rawId = call.id == null ? "" : String(call.id);
        const id = rawId === "" ? undefined : rawId;
        // 先按 id 精确查找；按 wireIndex 兜底时若已有块带不同的非空 id（并行调用复用同 index），
        // 绝不复用旧块，否则会覆盖前一条调用并把两段参数拼成坏 JSON。
        let block = id === undefined ? undefined : toolsById.get(id);
        if (!block && wireIndex !== undefined) {
          const byIndex = toolsByIndex.get(wireIndex);
          if (byIndex && (id === undefined || byIndex.id === "" || byIndex.id === id)) {
            block = byIndex;
          }
        }
        // 无主片段只在「当前仅一个工具块」时复用上一块。并行调用时归属不可判定，
        // 串进最后一块会把两条调用的参数拼成坏 JSON，并污染已经正确的那一条。
        if (!block && wireIndex === undefined && id === undefined && order.filter(b => b.kind === "tool-call").length === 1) {
          block = lastToolBlock;
        }
        if (!block) {
          block = open("tool-call", {
            id: "", name: "", fallbackId: wireIndex === undefined ? `call_unindexed_${nextIndex}` : `call_${wireIndex}`,
          });
          yield { type: "block-start", index: block.index, blockType: "tool-call" };
        }
        if (wireIndex !== undefined) toolsByIndex.set(wireIndex, block);
        if (id !== undefined) {
          block.id = id;
          toolsById.set(id, block);
        }
        lastToolBlock = block;
        // 续片段常带 name:"" 或 name:null，仅非空字符串才更新工具名，避免覆写为空串或 "null"。
        const fnName = typeof call.function?.name === "string" && call.function.name !== "" ? call.function.name : undefined;
        if (fnName !== undefined) block.name = fnName;
        const fragment = typeof call.function?.arguments === "string" ? call.function.arguments : "";
        block.text += fragment;
        if (fragment || id !== undefined || fnName !== undefined) {
          yield {
            type: "tool-call-delta", index: block.index, id: toolCallId(block),
            ...(block.name ? { name: block.name } : {}), argumentsDelta: fragment,
          };
        }
      }
      if (typeof choice.finish_reason === "string" && choice.finish_reason !== "") finish = mappedFinish(choice.finish_reason);
    }
    if (chunk?.usage) usage = mappedUsage(chunk.usage);
  }

  if (signal?.aborted) throw new LlmError("GLM Chat 请求已取消", "ABORTED", { cause: signal.reason });
  if (!finish) throw new LlmError("GLM Chat 流在 finish_reason 前关闭", "STREAM_CLOSED");
  for (const block of order) yield { type: "block-end", index: block.index, block: closeBlock(block) };
  if (usage) yield { type: "usage", usage };
  const hasToolCall = order.some((block) => block.kind === "tool-call");
  yield {
    type: "finish",
    reason: finish.kind === "stop" && order.length === 0
      ? { kind: "error", failure: failure("GLM Chat 返回空回复", "EMPTY_RESPONSE") }
      : finish.kind === "stop" && hasToolCall
        ? { kind: "tool-calls" }
        : finish,
  };
}

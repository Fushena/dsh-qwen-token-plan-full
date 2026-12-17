import * as llmModule from "@deepseek-ai/dsh-llm";

import { resolveReasoningEffort, shadowedFunctionNames } from "./harness.js";
import {
  formatOffloadedImage,
  formatRequestImageHandle,
  imageAttachmentKey,
  prepareRequestImages,
} from "./image-policy.js";

const { LlmError } = llmModule;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
export function sanitizeText(text) { return String(text ?? "").replace(LONE_SURROGATE_RE, "\uFFFD"); }
export { formatOffloadedImage };

function wrapSystemReminder(text) {
  const escaped = sanitizeText(text).replaceAll("</system-reminder>", "<\\/system-reminder>");
  return `<system-reminder>\n${escaped}\n</system-reminder>`;
}

function imageBlocks(block, versions, attachments, mapHostPath) {
  if (block.offloaded === true) {
    return [{ type: "input_text", text: sanitizeText(formatOffloadedImage(block, attachments, mapHostPath)) }];
  }
  const version = versions.get(imageAttachmentKey(block.attachment));
  if (!version) throw new LlmError("请求图片预处理缺失", "UNSUPPORTED_CONTENT");
  const out = [];
  const handle = formatRequestImageHandle(block.attachment, version, attachments, mapHostPath);
  if (handle) out.push({ type: "input_text", text: sanitizeText(handle) });
  out.push({
    type: "input_image",
    image_url: `data:${version.mediaType};base64,${Buffer.from(version.data).toString("base64")}`,
  });
  return out;
}

function inputContent(blocks, versions, attachments, mapHostPath) {
  const result = [];
  for (const block of blocks ?? []) {
    if (block.type === "text") result.push({ type: "input_text", text: sanitizeText(block.text) });
    else if (block.type === "image") result.push(...imageBlocks(block, versions, attachments, mapHostPath));
    else if (block.type === "tool-result") result.push(...inputContent(block.content, versions, attachments, mapHostPath));
    // file / tool-addition / tool-removal / reasoning：请求装配已投影为文本或无需重放，跳过。
  }
  return result;
}

function toolOutput(block, versions, attachments, mapHostPath) {
  const content = inputContent(block.content, versions, attachments, mapHostPath);
  if (content.length === 0) return block.isError ? "(工具执行失败且没有输出)" : "(工具没有输出)";
  if (content.every((item) => item.type === "input_text")) return content.map((item) => item.text).join("\n");
  return content;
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

function flushAssistantText(items, text) {
  if (text.length === 0) return "";
  items.push({
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: sanitizeText(text), annotations: [] }],
  });
  return "";
}

function convertMessage(message, versions, attachments, mapHostPath, seenConversationTurn) {
  if (message.role === "system" || message.role === "developer") {
    const text = (message.content ?? []).filter((block) => block.type === "text").map((block) => block.text).join("");
    if (!text) return [];
    // 前置 system 保留为 system 角色；会话中途因 systemPromptUpdate="in-history" 追加的增量更新
    // 投影为 <system-reminder> 用户消息，既兼容所有模型的 chat template，又 100% 保护前序 KV Cache 前缀。
    if (seenConversationTurn) {
      return [{ role: "user", content: [{ type: "input_text", text: wrapSystemReminder(text) }] }];
    }
    return [{ role: "system", content: sanitizeText(text) }];
  }
  if (message.role === "assistant") {
    const items = [];
    let text = "";
    for (const block of message.content) {
      if (block.type === "text") text += block.text;
      else if (block.type === "tool-call") {
        text = flushAssistantText(items, text);
        items.push({ type: "function_call", call_id: String(block.id), name: block.name, arguments: sanitizeText(block.arguments || "{}") });
      } else if (block.type === "image") {
        text += projectAssistantImage(block, attachments, mapHostPath);
      }
      // reasoning / file 不重放，避免把上一轮思维链伪装为当前模型的原生推理项。
    }
    flushAssistantText(items, text);
    return items;
  }
  if (message.role === "tool") {
    // dsh-llm 0.2.x/0.3.x：工具结果是独立消息 ToolResultMessage{role:"tool",toolCallId}。
    const content = inputContent(message.content, versions, attachments, mapHostPath);
    let output;
    if (content.length === 0) output = message.isError ? "(工具执行失败且没有输出)" : "(工具没有输出)";
    else if (content.every((item) => item.type === "input_text")) output = content.map((item) => item.text).join("\n");
    else output = content;
    return [{ type: "function_call_output", call_id: String(message.toolCallId), output }];
  }

  const items = [];
  const ordinary = [];
  for (const block of message.content) {
    if (block.type === "tool-result") {
      // dsh-llm 0.1.x 兼容形状：工具结果内嵌在 user 消息里。
      items.push({
        type: "function_call_output",
        call_id: String(block.toolCallId),
        output: toolOutput(block, versions, attachments, mapHostPath),
      });
    } else ordinary.push(block);
  }
  const content = inputContent(ordinary, versions, attachments, mapHostPath);
  if (content.length) items.push({ role: "user", content });
  return items;
}

/** 将 DSH 的 provider-neutral 历史转换为 Qwen Responses input items。 */
export async function buildInput(options, model, attachments, mapHostPath, imagePolicy) {
  const versions = await prepareRequestImages(options.messages, {
    model, attachments, signal: options.signal, policy: imagePolicy, routeLabel: "Qwen Responses",
  });
  const input = [];
  if (options.system) input.push({ role: "system", content: sanitizeText(options.system) });
  let seenConversationTurn = false;
  for (const message of options.messages ?? []) {
    const converted = convertMessage(message, versions, attachments, mapHostPath, seenConversationTurn);
    if (converted.length > 0 && message.role !== "system" && message.role !== "developer") {
      seenConversationTurn = true;
    }
    input.push(...converted);
  }
  return input;
}

export function functionToolDeclarations(tools = []) {
  return tools.map((tool) => ({
    type: "function",
    name: tool.name,
    description: sanitizeText(tool.description),
    parameters: tool.parameters,
  }));
}

export async function buildRequestBody(options, model, attachments, harnessTools, mapHostPath, extra = {}) {
  if (options.stop?.length) throw new LlmError("Qwen Responses API 未声明支持 stop 参数", "UNSUPPORTED_OPTION");
  // 工具仲裁规则（与 DSH 自带模型、以及 ark 插件的工具互不影响）：
  // 1) harnessTools 已由 adapter 按权益与请求用途过滤，只剩「本次真能用的」服务端内置工具；
  // 2) 这些内置工具优先——同能力的 DSH 本地函数让位（只让位这些名字，其余不受影响）；
  // 3) 权益耗尽后内置工具被滤掉，同名本地函数自动重新出现（回退到 DSH 自己的工具）；
  // 4) normal 模式（effort=none）Token Plan 拒绝思考型内置工具，此时退回全部本地函数。
  const effort = resolveReasoningEffort(options, model);
  const declaredFunctions = functionToolDeclarations(options.tools);
  // Token Plan rejects thinking-only built-ins in normal mode. Keep DSH
  // functions available in both modes instead of letting provider tools fail.
  const builtins = effort === "none" ? [] : [...new Set(harnessTools)];
  // 让位的只有「本次真声明了」的内置工具；先算出最终声明集合，再据此剔除本地函数。
  const candidateBuiltins = builtins.filter((type) =>
    type !== "web_extractor" || (builtins.includes("web_search") && effort !== "none"));
  const shadowed = shadowedFunctionNames(candidateBuiltins, declaredFunctions.map((tool) => tool.name));
  const keptFunctions = declaredFunctions.filter((tool) => !shadowed.has(tool.name));
  const tools = [
    ...keptFunctions,
    ...candidateBuiltins.map((type) => ({ type })),
  ];
  const maximum = Number.isFinite(model.maxTokens) && model.maxTokens > 0 ? model.maxTokens : 16384;
  const requested = Number.isFinite(options.maxTokens) && options.maxTokens > 0 ? options.maxTokens : maximum;
  const body = {
    model: model.id,
    input: await buildInput(options, model, attachments, mapHostPath, extra?.imagePolicy),
    stream: true,
    max_output_tokens: Math.max(16, Math.min(Math.floor(requested), maximum)),
  };
  if (typeof extra?.promptCacheKey === "string" && extra.promptCacheKey) {
    body.prompt_cache_key = extra.promptCacheKey;
  }
  if (tools.length) {
    body.tools = tools;
    body.tool_choice = "auto";
  }
  if (effort) body.reasoning = { effort };
  if (options.temperature !== undefined) body.temperature = options.temperature;
  return body;
}

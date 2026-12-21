import { randomUUID } from "node:crypto";
import { siteProfileFor } from "./console-auth.js";

/**
 * 阿里云百炼千问 Token Plan 控制台 CLI 网关客户端（完全免 Cookie、免 sec_token）。
 *
 * 使用 `Authorization: Bearer <cliAccessToken>` 直连官方百炼 CLI 控制台网关
 * （国内站 `https://bailian-cs.console.aliyun.com/cli/api.json`，
 *  国际站 `https://bailian-singapore-cs.alibabacloud.com/cli/api.json`），
 * 与官方 `bailian-cli`（`bl usage token-plan` / `bl token-plan harness-quota`）完全同源。
 * 任何失败都应由调用方降级处理——本模块只负责取数和抛错。
 */

/** 等级配额表内置快照（单位 Credits）。网关不可达时的兜底。 */
export const BUILTIN_TIER_QUOTA = Object.freeze({
  lite: Object.freeze({ five_hour: 700, monthly: 11500 }),
  essential: Object.freeze({ five_hour: 1800, monthly: 25500 }),
  standard: Object.freeze({ five_hour: 3000, monthly: 80000 }),
  pro: Object.freeze({ five_hour: 12000, monthly: 180000 }),
});

/**
 * 每项 Harness 权益一个计费周期的官方配额（定价页「Harness 权益」表）。
 * 剩余额度 = 配额 − 本地记录的返回/调用次数（额度耗尽即停用该权益工具）。
 */
export const ENTITLEMENT_QUOTAS = Object.freeze({
  search_pro: Object.freeze({ unit: "次", standard: 100, pro: 500 }),
  vertical_search: Object.freeze({ unit: "次", standard: 100, pro: 500 }),
  webfetch: Object.freeze({ unit: "次", standard: 1000, pro: 5000 }),
  code_interpreter: Object.freeze({ unit: "次", standard: 100, pro: 500 }),
  tts: Object.freeze({ unit: "字符", standard: 10000, pro: 10000 }),
  asr: Object.freeze({ unit: "秒", standard: 18000, pro: 18000 }),
  image_generation: Object.freeze({ unit: "张", standard: 20, pro: 50 }),
});

/** 服务端工具类型（含 SSE 的 *_call 形式）/ 媒体工具 → 权益键。 */
export const TOOL_TO_EQUITY = Object.freeze({
  web_search: "search_pro",
  web_search_call: "search_pro",
  web_search_image: "vertical_search",
  web_search_image_call: "vertical_search",
  image_search: "vertical_search",
  image_search_call: "vertical_search",
  web_extractor: "webfetch",
  web_extractor_call: "webfetch",
  code_interpreter: "code_interpreter",
  code_interpreter_call: "code_interpreter",
  image_generation: "image_generation",
  search_pro: "search_pro",
  vertical_search: "vertical_search",
  webfetch: "webfetch",
  tts: "tts",
  asr: "asr",
});

const API_PREFIX = "zeldaHttp.apikeyMgr./tokenplan/personal/api/v2";

function isNotLoginedCode(code) {
  const str = typeof code === "string" ? code : "";
  return str === "NotLogined" || str.endsWith(".NotLogined") || /NotLogined|InvalidToken|TokenExpired/i.test(str);
}

export function isAuthExpiredError(error) {
  return error?.kind === "AUTH_EXPIRED" || error?.code === "OAUTH_EXPIRED";
}

function makeGatewayError(message, { authExpired = false, apiCode = "" } = {}) {
  const err = new Error(message);
  if (authExpired) err.kind = "AUTH_EXPIRED";
  if (apiCode) err.apiCode = apiCode;
  return err;
}

function parseJsonOrThrow(text, label, status = 200) {
  try {
    return JSON.parse(text);
  } catch {
    throw makeGatewayError(`${label} 返回非 JSON（HTTP ${status}）`, {
      authExpired: status === 401 || status === 403,
    });
  }
}

function detectNotLogined(outer) {
  const candidates = [
    outer?.code,
    outer?.errorCode,
    outer?.data?.errorCode,
    outer?.data?.code,
    outer?.data?.DataV2?.errorCode,
    outer?.data?.DataV2?.data?.code,
    outer?.data?.DataV2?.data?.errorCode,
  ];
  for (const code of candidates) {
    if (isNotLoginedCode(code)) return String(code);
  }
  return "";
}

/**
 * 调用百炼官方 CLI 控制台网关（Authorization: Bearer <cliAccessToken>，免 Cookie）。
 */
async function postCliGateway(apiPath, extraData, {
  token,
  site = "domestic",
  region,
  gatewayOrigin,
  fetchImpl = globalThis.fetch,
  signal,
  label = apiPath,
}) {
  if (typeof token !== "string" || token.trim() === "") {
    throw makeGatewayError("缺少百炼控制台授权令牌（请点击「授权登录」或配置阿里云 AccessKey）", { authExpired: true });
  }
  const profile = siteProfileFor(site);
  const resolvedRegion = region || profile.region;
  const resolvedOrigin = String(gatewayOrigin || profile.consoleGateway).replace(/\/+$/, "");
  const gatewayAction = profile.gatewayAction;

  const params = {
    Api: apiPath,
    V: "1.0",
    Data: {
      ...(extraData ?? {}),
      cornerstoneParam: {
        protocol: "V2",
        console: "ONE_CONSOLE",
        productCode: "p_efm",
        switchUserType: 3,
        consoleSite: "BAILIAN_ALIYUN",
      },
    },
  };
  const query = new URLSearchParams({
    action: gatewayAction,
    product: "sfm_bailian",
    api: apiPath,
  });
  const body = new URLSearchParams({
    params: JSON.stringify(params),
    region: resolvedRegion,
  });

  const response = await fetchImpl(`${resolvedOrigin}/cli/api.json?${query.toString()}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "*/*",
      authorization: `Bearer ${token.trim()}`,
    },
    body: body.toString(),
    redirect: "error",
    signal,
  });
  const text = await response.text();
  if (!response.ok) {
    const authExpired = response.status === 401 || response.status === 403;
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* ignore */ }
    const notLogined = parsed ? detectNotLogined(parsed) : "";
    throw makeGatewayError(`网关 ${label} HTTP ${response.status}${notLogined ? ` (${notLogined})` : ""}`, {
      authExpired: authExpired || Boolean(notLogined),
      apiCode: notLogined,
    });
  }
  const outer = parseJsonOrThrow(text, `网关 ${label}`, response.status);
  const notLogined = detectNotLogined(outer);
  if (notLogined) {
    throw makeGatewayError(`网关 ${label} 授权已失效（${notLogined}）`, { authExpired: true, apiCode: notLogined });
  }
  return { outer, text };
}

function unwrapGatewayJson(outer, text, apiName, { requireCodeSuccess = true } = {}) {
  const payload = outer?.data?.DataV2?.data;
  const ok = requireCodeSuccess
    ? Boolean(payload && payload.success === true && (payload.code === "SUCCESS" || payload.code == null))
    : Boolean(payload && payload.success === true);
  if (!ok) {
    const msg = payload?.msg ?? outer?.data?.errorMsg ?? outer?.message ?? text.slice(0, 160);
    throw makeGatewayError(`网关 ${apiName} 返回失败：${msg}`);
  }
  return payload.data ?? null;
}

async function callGateway(apiName, opts) {
  const { outer, text } = await postCliGateway(`${API_PREFIX}/${apiName}`, null, { ...opts, label: apiName });
  return unwrapGatewayJson(outer, text, apiName, { requireCodeSuccess: true });
}

async function callGatewayRaw(apiPath, data, opts) {
  const { outer, text } = await postCliGateway(apiPath, data, { ...opts, label: apiPath });
  return unwrapGatewayJson(outer, text, apiPath, { requireCodeSuccess: false });
}

/**
 * 拉取等级与配额全量信息（免 Cookie，经百炼 CLI 网关 Bearer cliAccessToken）。
 * @returns {Promise<{specCode: string, quota: Record<string, {five_hour: number, monthly: number}>,
 *   usage: {per1MonthPercentage: number, per1MonthResetTime: number},
 *   subscription: {remainingDays?: number, endTime?: number}, partial: boolean, fetchedAt: number}>}
 */
export async function fetchTierInfo({
  token,
  site = "domestic",
  region,
  gatewayOrigin,
  fetchImpl = globalThis.fetch,
  signal,
} = {}) {
  const opts = { token, site, region, gatewayOrigin, fetchImpl, signal };
  const [usageRes, quotaRes, subRes] = await Promise.allSettled([
    callGateway("usage", opts),
    callGateway("quota-config", opts),
    callGateway("subscription", opts),
  ]);

  // 任一接口明确报授权失效（NotLogined / 401）必须向上抛以便触发令牌续期。
  for (const r of [usageRes, quotaRes, subRes]) {
    if (r.status === "rejected" && isAuthExpiredError(r.reason)) {
      throw r.reason;
    }
  }
  if (usageRes.status === "rejected") throw usageRes.reason;
  const usage = usageRes.value;
  const quota = quotaRes.status === "fulfilled" && quotaRes.value && typeof quotaRes.value === "object"
    ? quotaRes.value
    : BUILTIN_TIER_QUOTA;
  const subscription = subRes.status === "fulfilled" ? (subRes.value ?? {}) : {};
  const specCode = String(subscription?.specCode ?? "");

  const rawRemainingDays = subscription?.remainingDays;
  const remainingDays = rawRemainingDays !== null && rawRemainingDays !== undefined && rawRemainingDays !== ""
    ? Number(rawRemainingDays)
    : Number.NaN;

  return {
    specCode,
    quota,
    partial: quotaRes.status === "rejected" || subRes.status === "rejected",
    usage: {
      per1MonthPercentage: Number(usage?.per1MonthPercentage) || 0,
      per1MonthResetTime: Number(usage?.per1MonthResetTime) || 0,
    },
    subscription: {
      ...(Number.isFinite(remainingDays) ? { remainingDays } : {}),
      ...(Number(subscription?.endTime) ? { endTime: Number(subscription.endTime) } : {}),
    },
    fetchedAt: Date.now(),
  };
}

/** 权益明细 API（与 `bl token-plan harness-quota` 同源）：每项 Harness 权益的周期总量与剩余量。 */
const EQUITY_API = "zeldaEasy.bailian-commerce.tokenPlan.queryTokenPlanEquityInfo";

/**
 * equityType → 面板行与单位映射。
 */
export const EQUITY_TYPES = Object.freeze({
  tokenplan_harnesstool_search_pro: { key: "search_pro", unit: "次" },
  tokenplan_harnesstool_vertical_search: { key: "vertical_search", unit: "次" },
  tokenplan_harnesstool_webfetch: { key: "webfetch", unit: "次" },
  tokenplan_mcp_codeinterpreter: { key: "code_interpreter", unit: "次" },
  tokenplan_harnesstool_tts: { key: "tts", unit: "字符" },
  tokenplan_harnesstool_asr: { key: "asr", unit: "秒" },
  tokenplan_harnesstool_image_generation: { key: "image_generation", unit: "张" },
});

/**
 * 拉取 7 项 Harness 权益的剩余/周期配额（免 Cookie）。返回 [{ key, unit, available, total }]。
 */
export async function fetchEquityInfo({
  token,
  site = "domestic",
  region,
  gatewayOrigin,
  fetchImpl = globalThis.fetch,
  signal,
} = {}) {
  const raw = await callGatewayRaw(
    EQUITY_API,
    { queryTokenPlanEquityInfoRequest: { requestId: randomUUID() } },
    { token, site, region, gatewayOrigin, fetchImpl, signal },
  );
  if (!Array.isArray(raw?.tokenPlanEquityInfos)) throw new Error("权益接口未返回额度列表");
  const items = raw.tokenPlanEquityInfos;
  const byKey = new Map();
  for (const item of items) {
    const meta = EQUITY_TYPES[String(item?.equityType ?? "")];
    const available = Number(item?.availableQuota);
    const total = Number(item?.totalQuota);
    if (!meta || !Number.isFinite(available) || !Number.isFinite(total) || total <= 0) continue;
    const prev = byKey.get(meta.key);
    const addAvail = Math.max(0, Math.round(available));
    const addTotal = Math.round(total);
    if (prev) {
      prev.available += addAvail;
      prev.total += addTotal;
    } else {
      byKey.set(meta.key, { key: meta.key, unit: meta.unit, available: addAvail, total: addTotal });
    }
  }
  return [...byKey.values()];
}

/**
 * 「服务自带免费额度」的 Template.Name → 面板行与单位映射。
 */
export const SERVICE_QUOTA_TYPES = Object.freeze({
  tool_search_pro_count: { key: "search_pro", unit: "次" },
  tool_vertical_search_count: { key: "vertical_search", unit: "次" },
  tool_web_fetch_count: { key: "webfetch", unit: "次" },
  mcp_call_count_mode: { key: "code_interpreter", unit: "次" },
  mcp_input_chars_mode: { key: "tts", unit: "字符" },
  mcp_asr_mode: { key: "asr", unit: "秒" },
  mcp_image_mode: { key: "image_generation", unit: "张" },
  mcp_video_mode: { key: "video_generation", unit: "秒" },
});

/** 服务自带免费额度所属商品码（「阿里云百炼自研工具」）。 */
export const SERVICE_QUOTA_COMMODITY = "sfm_plugin_public_cn";

/**
 * 经 CLI 网关调用非 BroadScopeAspnGateway 的控制台 OpenAPI（product + action，Bearer token 免 Cookie）。
 */
async function callCliOpenApi(product, action, params, {
  token,
  site = "domestic",
  region,
  gatewayOrigin,
  fetchImpl = globalThis.fetch,
  signal,
}) {
  if (typeof token !== "string" || token.trim() === "") {
    throw makeGatewayError("缺少百炼控制台授权令牌", { authExpired: true });
  }
  const profile = siteProfileFor(site);
  const resolvedRegion = region || profile.region;
  const resolvedOrigin = String(gatewayOrigin || profile.consoleGateway).replace(/\/+$/, "");

  const query = new URLSearchParams({ action, product });
  const body = new URLSearchParams({
    product,
    action,
    region: resolvedRegion,
    params: JSON.stringify(params ?? {}),
  });
  const response = await fetchImpl(`${resolvedOrigin}/cli/api.json?${query.toString()}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
      authorization: `Bearer ${token.trim()}`,
    },
    body: body.toString(),
    redirect: "error",
    signal,
  });
  const text = await response.text();
  if (!response.ok) {
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* ignore */ }
    const notLogined = parsed ? detectNotLogined(parsed) : "";
    throw makeGatewayError(`OpenAPI ${product}/${action} HTTP ${response.status}${notLogined ? ` (${notLogined})` : ""}`, {
      authExpired: response.status === 401 || Boolean(notLogined),
      apiCode: notLogined,
    });
  }
  const outer = parseJsonOrThrow(text, `OpenAPI ${product}/${action}`, response.status);
  const notLogined = detectNotLogined(outer);
  if (notLogined) {
    throw makeGatewayError(`OpenAPI ${product}/${action} 授权已失效（${notLogined}）`, {
      authExpired: true,
      apiCode: notLogined,
    });
  }
  if (
    outer?.success === false || outer?.Success === false
    || outer?.data?.success === false || outer?.data?.Success === false
  ) {
    // HTTP 200 也可能是内层业务拒绝。仅使用可识别的原因，避免把原始响应带入日志。
    if (outer?.data?.errorCode === "Bad Request") {
      throw makeGatewayError(`OpenAPI ${product}/${action} 请求被拒绝（Bad Request）`, { apiCode: "Bad Request" });
    }
    const code = outer?.data?.Code ?? outer?.data?.code ?? outer?.code ?? outer?.Code ?? "";
    const msg = outer?.data?.Message ?? outer?.data?.message ?? outer?.message ?? outer?.Message ?? text.slice(0, 160);
    throw makeGatewayError(`OpenAPI ${product}/${action} 返回失败${code ? `（${code}）` : ""}：${msg}`);
  }
  for (const rawCode of [outer?.code ?? outer?.Code, outer?.data?.Code ?? outer?.data?.code]) {
    const codeStr = rawCode == null ? "" : String(rawCode).trim();
    if (codeStr !== "" && !/^(0|200|ok|success)$/i.test(codeStr)) {
      const msg = outer?.data?.Message ?? outer?.data?.message ?? outer?.message ?? outer?.Message ?? text.slice(0, 160);
      throw makeGatewayError(`OpenAPI ${product}/${action} 返回错误（${codeStr}）：${msg}`);
    }
  }
  const data = outer?.data?.Data ?? outer?.data;
  if (data == null) {
    throw makeGatewayError(`OpenAPI ${product}/${action} 返回失败：${outer?.data?.Message ?? outer?.message ?? text.slice(0, 160)}`);
  }
  return data;
}

/**
 * DescribeFqInstance 的 EndTime 形如 "Wed Dec 02 00:00:00 CST 2026"。
 * 把 CST 显式换为 GMT+0800 防止 V8 误认美国中部时间。
 */
function parseQuotaTime(value) {
  if (typeof value !== "string" || value === "") return null;
  const ms = Date.parse(value.replace(/\bCST\b/, "GMT+0800"));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * 拉取「服务自带免费额度」（第一层，免 Cookie）。
 * 若 CLI 网关暂未放行 freetier/BssOpenAPI-V3，调用方会静默降级而保留第二层套餐权益。
 */
export async function fetchServiceQuotas({
  token,
  site = "domestic",
  region,
  gatewayOrigin,
  fetchImpl = globalThis.fetch,
  signal,
} = {}) {
  const opts = { token, site, region, gatewayOrigin, fetchImpl, signal };
  const templates = await callCliOpenApi(
    "freetier",
    "ListBailianFreetier",
    { CommodityList: [SERVICE_QUOTA_COMMODITY] },
    opts,
  );
  if (!Array.isArray(templates)) {
    throw makeGatewayError("OpenAPI freetier/ListBailianFreetier 返回非数组模板列表");
  }
  const codes = templates
    .map((item) => item?.TemplateCode)
    .filter((code) => typeof code === "string" && code !== "");
  if (codes.length === 0) return [];
  const raw = await callCliOpenApi(
    "BssOpenAPI-V3",
    "DescribeFqInstance",
    { TemplateCodes: codes },
    opts,
  );
  const instances = Array.isArray(raw) ? raw : (Array.isArray(raw?.Items) ? raw.Items : (Array.isArray(raw?.items) ? raw.items : null));
  if (!instances) {
    throw makeGatewayError("OpenAPI BssOpenAPI-V3/DescribeFqInstance 返回非数组实例列表");
  }
  const byKey = new Map();
  for (const item of instances) {
    const meta = SERVICE_QUOTA_TYPES[String(item?.Template?.Name ?? "")];
    if (!meta) continue;
    if (String(item?.Status ?? "").toLowerCase() !== "valid") continue;
    const total = Number(item?.InitCapacity?.BaseValue);
    const available = Number(item?.CurrCapacity?.BaseValue);
    if (!Number.isFinite(total) || !Number.isFinite(available) || total <= 0) continue;
    const addAvail = Math.max(0, Math.round(available));
    const addTotal = Math.round(total);
    const expiresAt = parseQuotaTime(item?.EndTime);
    const prev = byKey.get(meta.key);
    if (prev) {
      prev.available += addAvail;
      prev.total += addTotal;
      if (expiresAt !== null && (prev.expiresAt === null || expiresAt < prev.expiresAt)) {
        prev.expiresAt = expiresAt;
      }
    } else {
      byKey.set(meta.key, {
        key: meta.key,
        unit: meta.unit,
        available: addAvail,
        total: addTotal,
        expiresAt,
      });
    }
  }
  return [...byKey.values()];
}

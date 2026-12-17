import { INVALID_CREDENTIAL_CODE, LlmError } from "@deepseek-ai/dsh-llm";
import * as credentialsModule from "@deepseek-ai/dsh-credentials";

const { credentialRef } = credentialsModule;
const LEGAL_API_KEY = /^[\x21-\x7E]+$/;
const CREDENTIAL_REF_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isValidCredentialRef(ref) {
  if (typeof ref !== "string" || ref === "") return false;
  if (typeof credentialsModule.isCredentialRefName === "function") {
    return credentialsModule.isCredentialRefName(ref);
  }
  return CREDENTIAL_REF_RE.test(ref);
}

function normalizeKey(raw) {
  if (typeof credentialsModule.normalizeApiKey === "function") {
    return credentialsModule.normalizeApiKey(raw);
  }
  const value = raw.trim();
  if (value.length === 0) return { ok: false, reason: "empty" };
  if (!LEGAL_API_KEY.test(value)) return { ok: false, reason: "illegalCharacters" };
  return { ok: true, value };
}

function assertUsableApiKey(raw, pluginName, ref) {
  const checked = normalizeKey(raw);
  if (checked.ok) return checked.value;
  throw new LlmError(
    checked.reason === "empty"
      ? `${pluginName}: the API key resolved from ${ref} is blank; set ${ref} to the raw key (the web Models page writes it) or export it in the launching environment`
      : `${pluginName}: the API key resolved from ${ref} contains characters no HTTP header can carry; set ${ref} to the raw key alone (the web Models page writes it)`,
    INVALID_CREDENTIAL_CODE,
  );
}

/**
 * 凭据解析：DSH 凭据服务 → 环境变量。每次调用重新解析（改 Key 不用重启）。
 * 找不到时抛 MISSING_CREDENTIAL，由调用方决定是否降级。
 */
export async function resolveApiKey(ctx, apiKeyEnv, pluginName) {
  const ref = typeof apiKeyEnv === "string" ? apiKeyEnv.trim() : "";
  if (ref === "") {
    throw new LlmError(
      `${pluginName}: 缺少 API Key 凭据配置。请在模型设置中配置凭据后重试。`,
      "MISSING_CREDENTIAL",
    );
  }
  const service = ctx.get?.("credentials") ?? ctx?.credentials;
  let stored;
  if (service && isValidCredentialRef(ref)) {
    try {
      const hit = await service.resolve(credentialRef(ref));
      stored = hit?.value;
    } catch { /* 回退环境变量 */ }
  }
  const envVal = process.env[ref];
  const raw = (typeof stored === "string" && stored.trim() !== "") ? stored : envVal;
  if (typeof raw !== "string" || raw.trim() === "") {
    if (service && !isValidCredentialRef(ref)) {
      throw new LlmError(
        `${pluginName}: 无效的凭据引用名（${ref}）。请在模型设置中配置合法的环境变量名。`,
        INVALID_CREDENTIAL_CODE,
      );
    }
    throw new LlmError(
      `${pluginName}: 缺少 API Key（${ref}）。请在模型设置中配置该凭据后重试。`,
      "MISSING_CREDENTIAL",
    );
  }
  return assertUsableApiKey(raw, pluginName, ref);
}

/** 软解析：拿不到 Key 返回 undefined，不抛错（目录刷新等后台任务用）。 */
export async function tryResolveApiKey(ctx, apiKeyEnv, pluginName) {
  try {
    return await resolveApiKey(ctx, apiKeyEnv, pluginName);
  } catch {
    return undefined;
  }
}

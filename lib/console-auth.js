/**
 * 阿里云百炼控制台无 Cookie 鉴权与签名（完全脱离 dsh-chrome-bridge 与浏览器 Cookie）。
 *
 * 与官方 bailian-cli（bl）采用同一套免 Cookie 协议，支持国内站与国际站：
 *   1. 静态 AccessKey（AK/SK）：从 DSH 凭据库 / 环境变量 / ~/.dsh/.env 读取
 *      ALIBABA_CLOUD_ACCESS_KEY_ID + ALIBABA_CLOUD_ACCESS_KEY_SECRET
 *      （兼容 BAILIAN_ACCESS_KEY_ID / BAILIAN_ACCESS_KEY_SECRET），
 *      通过 ACS3-HMAC-SHA256 签名调用 `GenerateCLIAccessToken` 换取 `cliAccessToken`，
 *      全程无浏览器、永久直连。
 *   2. 阿里云官方 OAuth 2.0 PKCE（国内站 signin.aliyun.com / 国际站 signin.alibabacloud.com）：
 *      - 打开系统默认浏览器完成官方授权（不依赖 Chrome、扩展或 Cookie）；
 *      - 本地临时回环 127.0.0.1:<随机端口>/oauth/callback 接收授权码；
 *      - /v1/token 换取 access_token + refresh_token（长期静默自动续期）；
 *      - /v1/exchange 换取临时 STS（AccessKeyId / AccessKeySecret / SecurityToken）；
 *      - GenerateCLIAccessToken 换取 cliAccessToken，以 Bearer Token 调用百炼 CLI 控制台网关；
 *      - 会话持久化至 ~/.dsh/.qwen-token-plan-oauth.json（0600 原子写，按站点隔离）。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { credentialRef } from "@deepseek-ai/dsh-credentials";

export const BAILIAN_OAUTH_SCOPE = "openid /internal/bailian/cli";
export const BAILIAN_CLI_TOKEN_PATH = "/modelstudio/cli/generateAccessToken";
export const BAILIAN_CLI_TOKEN_ACTION = "GenerateCLIAccessToken";
export const BAILIAN_CLI_TOKEN_VERSION = "2026-02-10";

export const SITE_PROFILES = Object.freeze({
  domestic: Object.freeze({
    site: "domestic",
    region: "cn-beijing",
    clientId: "4001958595402383681",
    scope: BAILIAN_OAUTH_SCOPE,
    authorizationUrl: "https://signin.aliyun.com/oauth2/v1/auth",
    oauthBaseUrl: "https://oauth.aliyun.com",
    modelStudioHost: "modelstudio.cn-beijing.aliyuncs.com",
    consoleGateway: "https://bailian-cs.console.aliyun.com",
    gatewayAction: "BroadScopeAspnGateway",
  }),
  international: Object.freeze({
    site: "international",
    region: "ap-southeast-1",
    clientId: "4102369295402391842",
    scope: BAILIAN_OAUTH_SCOPE,
    authorizationUrl: "https://signin.alibabacloud.com/oauth2/v1/auth",
    oauthBaseUrl: "https://oauth.alibabacloud.com",
    modelStudioHost: "modelstudio.ap-southeast-1.aliyuncs.com",
    consoleGateway: "https://bailian-singapore-cs.alibabacloud.com",
    gatewayAction: "IntlBroadScopeAspnGateway",
  }),
});

const DEFAULT_AK_REFS = Object.freeze(["ALIBABA_CLOUD_ACCESS_KEY_ID", "BAILIAN_ACCESS_KEY_ID"]);
const DEFAULT_SK_REFS = Object.freeze(["ALIBABA_CLOUD_ACCESS_KEY_SECRET", "BAILIAN_ACCESS_KEY_SECRET"]);
const OAUTH_LOGIN_TIMEOUT_MS = 10 * 60_000;
const EXPIRY_SKEW_MS = 60_000;
const CLI_TOKEN_TTL_MS = 25 * 60_000;

export function normalizeConsoleSite(site) {
  const s = String(site ?? "").trim().toLowerCase();
  if (s === "intl" || s === "international" || s === "ap-southeast-1" || s === "sg") return "international";
  return "domestic";
}

export function siteProfileFor(site) {
  return SITE_PROFILES[normalizeConsoleSite(site)];
}

/** OAuth 会话本地持久化路径（尊重 DSH_HOME，仅当前用户 0600 可读）。 */
export function oauthStorePath() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  return path.join(home, ".qwen-token-plan-oauth.json");
}

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function hmacSha256Hex(key, input) {
  return crypto.createHmac("sha256", key).update(input, "utf8").digest("hex");
}

function encodeRfc3986(value) {
  return encodeURIComponent(String(value ?? "")).replace(/[!'()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * 阿里云 OpenAPI ACS3-HMAC-SHA256 签名（与 bailian-cli-core 完全一致）。
 * 支持永久 AK/SK 与 OAuth 换取的临时 STS（传入 securityToken 自动带 x-acs-security-token）。
 */
export function signAcs3Request({
  accessKeyId,
  accessKeySecret,
  securityToken = "",
  action,
  version,
  host,
  pathname = "/",
  method = "POST",
  query = {},
  body = "",
  now = new Date(),
  nonce = crypto.randomUUID(),
}) {
  if (!accessKeyId || !accessKeySecret) {
    throw new Error("signAcs3Request: 缺少 accessKeyId 或 accessKeySecret");
  }
  const upperMethod = String(method || "POST").toUpperCase();
  const bodyStr = typeof body === "string" ? body : JSON.stringify(body);
  const xDate = now.toISOString().replace(/\.\d{3}Z$/, "Z");
  const payloadHash = sha256Hex(bodyStr);

  const headers = {
    host,
    "x-acs-action": action,
    "x-acs-version": version,
    "x-acs-date": xDate,
    "x-acs-signature-nonce": nonce,
    "x-acs-content-sha256": payloadHash,
    "content-type": "application/json",
  };
  if (securityToken) {
    headers["x-acs-security-token"] = securityToken;
  }

  const signedHeaderNames = Object.keys(headers)
    .filter((k) => k === "host" || k === "content-type" || k.startsWith("x-acs-"))
    .sort();
  const canonicalHeaders = `${signedHeaderNames.map((k) => `${k}:${headers[k]}`).join("\n")}\n`;
  const signedHeaders = signedHeaderNames.join(";");

  const queryString = Object.entries(query ?? {})
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)])
    .sort(([a1], [b1]) => (a1 < b1 ? -1 : a1 > b1 ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

  const canonicalRequest = [
    upperMethod,
    pathname || "/",
    queryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const algorithm = "ACS3-HMAC-SHA256";
  const stringToSign = `${algorithm}\n${sha256Hex(canonicalRequest)}`;
  const signature = hmacSha256Hex(accessKeySecret, stringToSign);
  headers.authorization = `${algorithm} Credential=${accessKeyId},SignedHeaders=${signedHeaders},Signature=${signature}`;

  return {
    url: `https://${host}${pathname || "/"}${queryString ? `?${queryString}` : ""}`,
    headers,
    xDate,
  };
}

/**
 * 调用 Model Studio OpenAPI `GenerateCLIAccessToken`（ACS3 签名）换取 `cliAccessToken`。
 */
export async function generateCliAccessToken({
  accessKeyId,
  accessKeySecret,
  securityToken = "",
  site = "domestic",
  modelStudioHost,
  fetchImpl = globalThis.fetch,
  signal,
}) {
  const profile = siteProfileFor(site);
  const host = modelStudioHost || profile.modelStudioHost;
  const signed = signAcs3Request({
    accessKeyId,
    accessKeySecret,
    securityToken,
    action: BAILIAN_CLI_TOKEN_ACTION,
    version: BAILIAN_CLI_TOKEN_VERSION,
    host,
    pathname: BAILIAN_CLI_TOKEN_PATH,
    method: "POST",
    body: "",
  });

  const res = await fetchImpl(signed.url, {
    method: "POST",
    headers: signed.headers,
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(25_000)]) : AbortSignal.timeout(25_000),
  });
  const text = await res.text();
  let payload = null;
  try { payload = JSON.parse(text); } catch { /* non-json */ }
  if (!res.ok) {
    const code = payload?.Code || payload?.code || "";
    const msg = payload?.Message || payload?.message || text.slice(0, 180) || `HTTP ${res.status}`;
    const err = new Error(`GenerateCLIAccessToken 失败（HTTP ${res.status}${code ? `; ${code}` : ""}）：${msg}`);
    err.status = res.status;
    err.apiCode = code;
    if (res.status === 401 || res.status === 403 || /InvalidSecurityToken|TokenExpired|InvalidAccessKey|SignatureDoesNotMatch/i.test(String(code))) {
      err.kind = "AUTH_EXPIRED";
    }
    throw err;
  }
  const token = typeof payload?.cliAccessToken === "string"
    ? payload.cliAccessToken.trim()
    : (typeof payload?.Data?.cliAccessToken === "string" ? payload.Data.cliAccessToken.trim() : "");
  if (!token) {
    throw new Error("GenerateCLIAccessToken 响应缺少 cliAccessToken");
  }
  return { cliAccessToken: token, fetchedAt: Date.now() };
}

function parseDotenvValue(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  if (s[0] === "\"" || s[0] === "'") {
    const quote = s[0];
    let out = "";
    for (let i = 1; i < s.length; i += 1) {
      const ch = s[i];
      if (quote === "\"" && ch === "\\" && i + 1 < s.length) {
        const next = s[i + 1];
        if (next === "\"" || next === "\\" || next === "$") {
          out += next;
          i += 1;
          continue;
        }
      }
      if (ch === quote) return out;
      out += ch;
    }
    return s.slice(1);
  }
  const hashIdx = s.indexOf("#");
  return (hashIdx >= 0 ? s.slice(0, hashIdx) : s).trim();
}

let envFileCache = null;

function readDotenvMap(envPath) {
  let st;
  try {
    st = fs.statSync(envPath);
  } catch {
    if (envFileCache?.filePath === envPath) envFileCache = null;
    return null;
  }
  if (
    envFileCache
    && envFileCache.filePath === envPath
    && envFileCache.mtimeMs === st.mtimeMs
    && envFileCache.size === st.size
  ) {
    return envFileCache.map;
  }
  const text = fs.readFileSync(envPath, "utf8");
  const map = new Map();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
    if (!match) continue;
    // 同名键以后出现的赋值为准（last-wins），与标准 dotenv 语义一致。
    map.set(match[1], parseDotenvValue(match[2]));
  }
  envFileCache = { filePath: envPath, mtimeMs: st.mtimeMs, size: st.size, map };
  return map;
}

function readEnvFallback(envName) {
  const direct = process.env[envName];
  if (typeof direct === "string" && direct.trim() !== "") return direct.trim();
  try {
    const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
    const map = readDotenvMap(path.join(home, ".env"));
    const val = map?.get(envName);
    if (typeof val === "string" && val !== "") return val;
  } catch { /* ignore */ }
  return "";
}

async function resolveSingleRef(ctx, refName) {
  const name = typeof refName === "string" ? refName.trim() : "";
  if (!name) return "";
  try {
    const credSvc = ctx?.get?.("credentials") ?? ctx?.credentials;
    if (credSvc && typeof credSvc.resolve === "function" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      const resolved = await credSvc.resolve(credentialRef(name));
      if (typeof resolved?.value === "string" && resolved.value.trim() !== "") {
        return resolved.value.trim();
      }
    }
  } catch { /* fall back to env */ }
  return readEnvFallback(name);
}

/** 解析静态阿里云 AccessKey（AK/SK）：严格按配对优先级解析，禁止跨账号混配主 AK 与备选 SK。 */
export async function resolveStaticAliyunAccessKey(ctx, {
  accessKeyIdEnv = DEFAULT_AK_REFS[0],
  accessKeySecretEnv = DEFAULT_SK_REFS[0],
} = {}) {
  const candidatePairs = [
    [accessKeyIdEnv, accessKeySecretEnv],
    [DEFAULT_AK_REFS[0], DEFAULT_SK_REFS[0]],
    [DEFAULT_AK_REFS[1], DEFAULT_SK_REFS[1]],
  ];
  const seen = new Set();
  for (const [rawAk, rawSk] of candidatePairs) {
    const akRef = typeof rawAk === "string" ? rawAk.trim() : "";
    const skRef = typeof rawSk === "string" ? rawSk.trim() : "";
    if (!akRef || !skRef) continue;
    const pairKey = `${akRef}\0${skRef}`;
    if (seen.has(pairKey)) continue;
    seen.add(pairKey);
    const [accessKeyId, accessKeySecret] = await Promise.all([
      resolveSingleRef(ctx, akRef),
      resolveSingleRef(ctx, skRef),
    ]);
    if (accessKeyId && accessKeySecret) {
      return { accessKeyId, accessKeySecret, source: "aksk" };
    }
    // 高优先级配对只配了一半时立即停止，避免把主账号 AK 错配给备用变量的 SK。
    if (accessKeyId || accessKeySecret) {
      return null;
    }
  }
  return null;
}

function readAllSessions(storeFile = oauthStorePath()) {
  try {
    const raw = fs.readFileSync(storeFile, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

function writeAllSessions(data, storeFile = oauthStorePath()) {
  let tmpPath = null;
  let fd = null;
  try {
    fs.mkdirSync(path.dirname(storeFile), { recursive: true, mode: 0o700 });
    const payload = JSON.stringify(data, null, 2);
    tmpPath = `${storeFile}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, payload, "utf8");
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, storeFile);
    tmpPath = null;
    try { fs.chmodSync(storeFile, 0o600); } catch { /* ignore */ }
    return true;
  } catch {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    if (tmpPath !== null) { try { fs.unlinkSync(tmpPath); } catch { /* ignore */ } }
    return false;
  }
}

export function loadOAuthSession(site = "domestic", storeFile = oauthStorePath()) {
  const key = normalizeConsoleSite(site);
  const all = readAllSessions(storeFile);
  const entry = all?.[key];
  if (!entry || typeof entry !== "object") return null;
  if (typeof entry.refreshToken !== "string" && typeof entry.accessToken !== "string") return null;
  return entry;
}

export function saveOAuthSession(site, session, storeFile = oauthStorePath()) {
  const key = normalizeConsoleSite(site);
  const all = readAllSessions(storeFile);
  all[key] = { ...session, site: key, savedAt: Date.now() };
  return writeAllSessions(all, storeFile);
}

export function clearOAuthSession(site = null, storeFile = oauthStorePath()) {
  if (!site) {
    try { fs.unlinkSync(storeFile); } catch { /* ignore */ }
    return;
  }
  const key = normalizeConsoleSite(site);
  const all = readAllSessions(storeFile);
  if (Object.hasOwn(all, key)) {
    delete all[key];
    if (Object.keys(all).length === 0) {
      try { fs.unlinkSync(storeFile); } catch { /* ignore */ }
    } else {
      writeAllSessions(all, storeFile);
    }
  }
}

/** 打开系统默认浏览器（不依赖 Chrome 与任何扩展）。 */
export function openSystemBrowser(url) {
  return new Promise((resolve) => {
    if (typeof url !== "string" || /[\r\n\t\0]/.test(url)) return resolve(false);
    let safeUrl;
    try {
      const target = new URL(url);
      if (target.protocol !== "https:") return resolve(false);
      safeUrl = target.href;
    } catch {
      return resolve(false);
    }
    const platform = process.platform;
    let cmd;
    let args;
    const opts = { timeout: 10_000, windowsHide: true };
    if (platform === "darwin") {
      cmd = "/usr/bin/open";
      args = [safeUrl];
    } else if (platform === "win32") {
      // 使用 PowerShell 单引号字面量调 Start-Process，彻底规避 cmd.exe 的 %VAR% 展开与元字符注入。
      const psEscaped = safeUrl.replaceAll("'", "''");
      cmd = "powershell.exe";
      args = ["-NoProfile", "-NonInteractive", "-Command", `Start-Process -FilePath '${psEscaped}'`];
    } else {
      cmd = "xdg-open";
      args = [safeUrl];
    }
    execFile(cmd, args, opts, (err) => resolve(!err));
  });
}

function escapeHtml(text) {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function callbackHtml(ok, title, message) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f7f8fa;color:#1f2329}.card{max-width:420px;padding:28px 32px;border-radius:14px;background:#fff;box-shadow:0 8px 30px rgba(0,0,0,.08);text-align:center}h1{margin:0 0 10px;font-size:18px;color:${ok ? "#1f7a52" : "#c62828"}}p{margin:0;font-size:14px;line-height:1.6;color:#525866}</style></head><body><div class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></div></body></html>`;
}

function parseOAuthTokenResponse(payload, fallbackRefreshToken = "", nowMs = Date.now()) {
  const accessToken = typeof payload?.access_token === "string" ? payload.access_token.trim() : "";
  if (!accessToken) throw new Error("阿里云 OAuth 响应缺少 access_token");
  const refreshToken = typeof payload?.refresh_token === "string" && payload.refresh_token.trim()
    ? payload.refresh_token.trim()
    : fallbackRefreshToken;
  const expiresIn = Number(payload?.expires_in);
  const accessTokenExpiresAt = Number.isFinite(expiresIn) && expiresIn > 0
    ? nowMs + expiresIn * 1000
    : nowMs + 3600_000;
  return { accessToken, refreshToken, accessTokenExpiresAt };
}

function parseStsExchangeResponse(payload, nowMs = Date.now()) {
  const accessKeyId = String(payload?.AccessKeyId ?? payload?.accessKeyId ?? "").trim();
  const accessKeySecret = String(payload?.AccessKeySecret ?? payload?.accessKeySecret ?? "").trim();
  const securityToken = String(payload?.SecurityToken ?? payload?.securityToken ?? "").trim();
  const rawExp = payload?.Expiration ?? payload?.expiration;
  const expiresAt = typeof rawExp === "string" ? Date.parse(rawExp) : Number(rawExp);
  if (!accessKeyId || !accessKeySecret || !securityToken || !Number.isFinite(expiresAt) || expiresAt <= nowMs) {
    throw new Error("阿里云 OAuth /v1/exchange 未返回有效 STS 凭据");
  }
  return { accessKeyId, accessKeySecret, securityToken, expiresAt };
}

/**
 * 阿里云百炼无 Cookie 鉴权管理器：
 * 同时支持静态 AK/SK 与阿里云官方 OAuth 2.0 PKCE（自动续期），输出可直接请求
 * `bailian-cs.console.aliyun.com/cli/api.json` 的 Bearer cliAccessToken。
 */
export class QwenConsoleAuth {
  #ctx;
  #fetch;
  #logger;
  #storeFile;
  #accessKeyIdEnv;
  #accessKeySecretEnv;
  #getSite;
  #openBrowser;
  #onSuccess;
  #now;
  #pending = null;
  #starting = null;
  #lastResult = null;
  #disposed = false;
  #authEpoch = 0;
  /** 内存级 cliAccessToken 缓存：按 `${source}:${site}:${ak}` 分键，避免每轮刷新都重复换 token。 */
  #cliTokenCache = new Map();
  /** 并发换取/续期去重。 */
  #inflightResolve = new Map();
  /** 按站点串行化 OAuth refresh_token 刷新，防止并发 :normal/:force 双花同一个轮转 refresh_token。 */
  #refreshingBySite = new Map();

  constructor({
    ctx = null,
    fetchImpl = globalThis.fetch,
    logger = null,
    storeFile = oauthStorePath(),
    accessKeyIdEnv = DEFAULT_AK_REFS[0],
    accessKeySecretEnv = DEFAULT_SK_REFS[0],
    getSite = () => "domestic",
    openBrowser = openSystemBrowser,
    onSuccess = null,
    now = () => Date.now(),
  } = {}) {
    this.#ctx = ctx;
    this.#fetch = fetchImpl;
    this.#logger = logger;
    this.#storeFile = storeFile;
    this.#accessKeyIdEnv = accessKeyIdEnv;
    this.#accessKeySecretEnv = accessKeySecretEnv;
    this.#getSite = getSite;
    this.#openBrowser = openBrowser;
    this.#onSuccess = onSuccess;
    this.#now = now;
  }

  #activeSite(overrideSite) {
    return normalizeConsoleSite(overrideSite ?? this.#getSite?.() ?? "domestic");
  }

  hasOAuthSession(site) {
    return loadOAuthSession(this.#activeSite(site), this.#storeFile) !== null;
  }

  /** 供前端状态接口展示授权模式与 OAuth 登录进度（兼容原 relogin 字段形态）。 */
  async authState(site) {
    const resolvedSite = this.#activeSite(site);
    const staticAk = await resolveStaticAliyunAccessKey(this.#ctx, {
      accessKeyIdEnv: this.#accessKeyIdEnv,
      accessKeySecretEnv: this.#accessKeySecretEnv,
    });
    const hasOAuth = loadOAuthSession(resolvedSite, this.#storeFile) !== null;
    const mode = staticAk ? "aksk" : (hasOAuth ? "oauth" : "none");
    return {
      mode,
      site: resolvedSite,
      akEnv: this.#accessKeyIdEnv,
      skEnv: this.#accessKeySecretEnv,
      login: this.state(resolvedSite),
    };
  }

  state(site) {
    if (this.#pending) {
      return {
        state: "waiting",
        startedAt: this.#pending.startedAt,
        authorizeUrl: this.#pending.authorizeUrl,
        site: this.#pending.site,
      };
    }
    if (this.#lastResult) return { ...this.#lastResult };
    const resolvedSite = this.#activeSite(site);
    return { state: loadOAuthSession(resolvedSite, this.#storeFile) ? "authorized" : "idle", site: resolvedSite };
  }

  /** 发起阿里云官方 OAuth 2.0 PKCE 授权（系统默认浏览器，不依赖 Chrome 扩展或 Cookie）。 */
  async start({ site, openBrowser = true } = {}) {
    if (this.#disposed) return { ok: false, state: "failed", message: "插件已停止" };
    if (this.#pending) {
      return {
        ok: true,
        state: "waiting",
        startedAt: this.#pending.startedAt,
        authorizeUrl: this.#pending.authorizeUrl,
        site: this.#pending.site,
      };
    }
    if (this.#starting) return this.#starting;

    const resolvedSite = this.#activeSite(site);
    const startEpoch = this.#authEpoch;

    const task = (async () => {
      const profile = siteProfileFor(resolvedSite);
      const stateToken = crypto.randomBytes(32).toString("base64url");
      const codeVerifier = crypto.randomBytes(48).toString("base64url");
      const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");

      let server;
      try {
        server = await this.#startCallbackServer({ stateToken, codeVerifier, profile });
      } catch (error) {
        if (this.#disposed) return { ok: false, state: "failed", message: "插件已停止" };
        const msg = error instanceof Error ? error.message : String(error);
        this.#lastResult = { state: "failed", message: `本地回调服务启动失败：${msg}`, at: this.#now() };
        return { ok: false, ...this.#lastResult };
      }

      if (this.#disposed || this.#pending || startEpoch !== this.#authEpoch) {
        try { server.httpServer.closeIdleConnections?.(); } catch { /* ignore */ }
        try { server.httpServer.close(); } catch { /* ignore */ }
        if (this.#disposed) return { ok: false, state: "failed", message: "插件已停止" };
        if (this.#pending) {
          return {
            ok: true,
            state: "waiting",
            startedAt: this.#pending.startedAt,
            authorizeUrl: this.#pending.authorizeUrl,
            site: this.#pending.site,
          };
        }
        return { ok: false, state: "cancelled", message: "授权会话已被重置" };
      }

      const redirectUri = `http://127.0.0.1:${server.port}/oauth/callback`;
      const authUrl = new URL(profile.authorizationUrl);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("client_id", profile.clientId);
      authUrl.searchParams.set("scope", profile.scope);
      authUrl.searchParams.set("redirect_uri", redirectUri);
      authUrl.searchParams.set("state", stateToken);
      authUrl.searchParams.set("code_challenge", codeChallenge);
      authUrl.searchParams.set("code_challenge_method", "S256");
      const authorizeUrl = authUrl.toString();
      const startedAt = this.#now();

      const timer = setTimeout(() => {
        if (this.#pending?.stateToken === stateToken) {
          this.#finishPending({ state: "failed", message: "等待浏览器授权超时（10 分钟）" });
        }
      }, OAUTH_LOGIN_TIMEOUT_MS);
      timer.unref?.();

      const abort = new AbortController();
      this.#pending = {
        site: resolvedSite,
        stateToken,
        codeVerifier,
        redirectUri,
        authorizeUrl,
        startedAt,
        server: server.httpServer,
        timer,
        abort,
        epoch: startEpoch,
      };
      this.#lastResult = null;

      let browserOpened = false;
      if (openBrowser && typeof this.#openBrowser === "function") {
        browserOpened = await this.#openBrowser(authorizeUrl).catch(() => false);
      }
      if (this.#disposed || this.#pending?.stateToken !== stateToken) {
        return {
          ok: false,
          state: this.#lastResult?.state ?? "cancelled",
          message: this.#lastResult?.message ?? "授权已取消",
        };
      }
      this.#logger?.info?.(`dsh-qwen-token-plan-full: 已启动阿里云 OAuth 授权（${resolvedSite}，回环端口 ${server.port}，浏览器${browserOpened ? "已打开" : "请手动点击链接"}）`);
      return { ok: true, state: "waiting", startedAt, authorizeUrl, browserOpened, site: resolvedSite };
    })().finally(() => {
      if (this.#starting === task) this.#starting = null;
    });
    this.#starting = task;
    return task;
  }

  cancel(reason = "用户取消了授权") {
    if (!this.#pending) return;
    this.#finishPending({ state: "cancelled", message: reason });
  }

  logout(site = null) {
    this.#authEpoch += 1;
    this.cancel("已退出授权");
    clearOAuthSession(site, this.#storeFile);
    this.#cliTokenCache.clear();
    this.#lastResult = { state: "idle", at: this.#now() };
  }

  invalidateTokenCache() {
    this.#authEpoch += 1;
    this.#cliTokenCache.clear();
  }

  dispose() {
    this.#disposed = true;
    this.#authEpoch += 1;
    if (this.#pending) {
      this.#finishPending({ state: "cancelled", message: "插件已停止" });
    }
  }

  /**
   * 获取可用于请求百炼 CLI 网关的 Bearer cliAccessToken。
   * 优先级：静态 AK/SK → OAuth 会话（自动续期）。未配置任何鉴权返回 null。
   */
  async resolveCliSession({ site, forceRefresh = false, signal } = {}) {
    const resolvedSite = this.#activeSite(site);
    const dedupeKey = `${resolvedSite}:${forceRefresh ? "force" : "normal"}`;
    if (this.#inflightResolve.has(dedupeKey)) {
      return this.#inflightResolve.get(dedupeKey);
    }
    const task = this.#doResolveCliSession({ resolvedSite, forceRefresh, signal }).finally(() => {
      if (this.#inflightResolve.get(dedupeKey) === task) {
        this.#inflightResolve.delete(dedupeKey);
      }
    });
    this.#inflightResolve.set(dedupeKey, task);
    return task;
  }

  async #doResolveCliSession({ resolvedSite, forceRefresh, signal }) {
    const profile = siteProfileFor(resolvedSite);
    const epoch = this.#authEpoch;
    const nowMs = this.#now();

    // 1. 静态 AK/SK（无浏览器永久直连）
    const staticAk = await resolveStaticAliyunAccessKey(this.#ctx, {
      accessKeyIdEnv: this.#accessKeyIdEnv,
      accessKeySecretEnv: this.#accessKeySecretEnv,
    });
    if (staticAk) {
      const cacheKey = `aksk:${resolvedSite}:${staticAk.accessKeyId}`;
      const cached = this.#cliTokenCache.get(cacheKey);
      if (!forceRefresh && cached && (nowMs - cached.fetchedAt) < CLI_TOKEN_TTL_MS) {
        return {
          token: cached.token,
          site: resolvedSite,
          region: profile.region,
          gatewayOrigin: profile.consoleGateway,
          source: "aksk",
        };
      }
      const { cliAccessToken } = await generateCliAccessToken({
        accessKeyId: staticAk.accessKeyId,
        accessKeySecret: staticAk.accessKeySecret,
        site: resolvedSite,
        fetchImpl: this.#fetch,
        signal,
      });
      if (!this.#disposed && epoch === this.#authEpoch) {
        this.#cliTokenCache.set(cacheKey, { token: cliAccessToken, fetchedAt: this.#now() });
      }
      return {
        token: cliAccessToken,
        site: resolvedSite,
        region: profile.region,
        gatewayOrigin: profile.consoleGateway,
        source: "aksk",
      };
    }

    // 2. OAuth 2.0 PKCE 会话（自动静默续期）
    let session = loadOAuthSession(resolvedSite, this.#storeFile);
    if (!session) return null;

    if (
      !forceRefresh
      && typeof session.cliAccessToken === "string"
      && session.cliAccessToken
      && Number.isFinite(session.cliTokenFetchedAt)
      && (nowMs - session.cliTokenFetchedAt) < CLI_TOKEN_TTL_MS
    ) {
      return {
        token: session.cliAccessToken,
        site: resolvedSite,
        region: profile.region,
        gatewayOrigin: profile.consoleGateway,
        source: "oauth",
      };
    }

    const obtainFreshSts = async (forceAccessToken = false) => {
      const curNow = this.#now();
      let accessToken = session.accessToken;
      const atValid = !forceAccessToken
        && typeof accessToken === "string"
        && accessToken
        && Number.isFinite(session.accessTokenExpiresAt)
        && session.accessTokenExpiresAt > curNow + EXPIRY_SKEW_MS;

      if (!atValid) {
        if (!session.refreshToken) {
          if (!this.#disposed && epoch === this.#authEpoch) {
            clearOAuthSession(resolvedSite, this.#storeFile);
          }
          const err = new Error("OAUTH_EXPIRED: 阿里云 OAuth 会话已过期，请重新点击「授权登录」");
          err.code = "OAUTH_EXPIRED";
          throw err;
        }
        const refreshed = await this.#refreshOAuthTokenSerialized(profile, session.refreshToken, signal, epoch);
        session = { ...session, ...refreshed };
        accessToken = refreshed.accessToken;
      }

      let freshSts;
      try {
        freshSts = await this.#exchangeSts(profile, accessToken, signal);
      } catch (exchangeError) {
        // access_token 可能在服务端提前吊销/失效：若持有 refreshToken，自动刷新一次再换 STS。
        if (session.refreshToken && exchangeError?.kind === "AUTH_EXPIRED") {
          const refreshed = await this.#refreshOAuthTokenSerialized(profile, session.refreshToken, signal, epoch);
          session = { ...session, ...refreshed };
          freshSts = await this.#exchangeSts(profile, refreshed.accessToken, signal);
        } else {
          throw exchangeError;
        }
      }
      session = { ...session, sts: freshSts };
      return freshSts;
    };

    // 2a. 确保 STS 有效
    let sts = session.sts;
    const stsValid = !forceRefresh
      && sts
      && sts.accessKeyId
      && sts.accessKeySecret
      && sts.securityToken
      && Number.isFinite(sts.expiresAt)
      && sts.expiresAt > nowMs + EXPIRY_SKEW_MS;

    if (!stsValid) {
      sts = await obtainFreshSts(forceRefresh);
    }

    // 2c. 用 STS 换取 cliAccessToken（若复用了缓存 STS 却遭服务端提前吊销，自动重换 STS 并重试一次）
    let cliAccessToken;
    try {
      ({ cliAccessToken } = await generateCliAccessToken({
        accessKeyId: sts.accessKeyId,
        accessKeySecret: sts.accessKeySecret,
        securityToken: sts.securityToken,
        site: resolvedSite,
        fetchImpl: this.#fetch,
        signal,
      }));
    } catch (cliError) {
      if (stsValid && cliError?.kind === "AUTH_EXPIRED") {
        sts = await obtainFreshSts(false);
        ({ cliAccessToken } = await generateCliAccessToken({
          accessKeyId: sts.accessKeyId,
          accessKeySecret: sts.accessKeySecret,
          securityToken: sts.securityToken,
          site: resolvedSite,
          fetchImpl: this.#fetch,
          signal,
        }));
      } else {
        throw cliError;
      }
    }
    session = { ...session, cliAccessToken, cliTokenFetchedAt: this.#now() };
    if (!this.#disposed && epoch === this.#authEpoch) {
      const saved = saveOAuthSession(resolvedSite, session, this.#storeFile);
      if (!saved) {
        this.#logger?.warn?.(`dsh-qwen-token-plan-full: 保存刷新后的 OAuth 会话失败（${resolvedSite}）`);
      }
    }
    return {
      token: cliAccessToken,
      site: resolvedSite,
      region: profile.region,
      gatewayOrigin: profile.consoleGateway,
      source: "oauth",
    };
  }

  /** 按站点串行化 OAuth 续期并立即持久化轮转后的 refresh_token，避免后续步骤失败导致新 refresh_token 丢失。 */
  async #refreshOAuthTokenSerialized(profile, refreshToken, signal, epoch) {
    const existing = this.#refreshingBySite.get(profile.site);
    if (existing) return existing;
    const task = (async () => {
      const refreshed = await this.#refreshOAuthToken(profile, refreshToken, signal, epoch);
      if (!this.#disposed && epoch === this.#authEpoch) {
        const latest = loadOAuthSession(profile.site, this.#storeFile) ?? {};
        const saved = saveOAuthSession(profile.site, { ...latest, ...refreshed }, this.#storeFile);
        if (!saved) {
          this.#logger?.warn?.(`dsh-qwen-token-plan-full: 持久化轮转后的 OAuth refresh_token 失败（${profile.site}）`);
        }
      }
      return refreshed;
    })().finally(() => {
      if (this.#refreshingBySite.get(profile.site) === task) {
        this.#refreshingBySite.delete(profile.site);
      }
    });
    this.#refreshingBySite.set(profile.site, task);
    return task;
  }

  async #refreshOAuthToken(profile, refreshToken, signal, epoch = this.#authEpoch) {
    const form = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: profile.clientId,
      refresh_token: refreshToken,
    });
    const res = await this.#fetch(`${profile.oauthBaseUrl}/v1/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: form.toString(),
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(25_000)]) : AbortSignal.timeout(25_000),
    });
    const text = await res.text();
    let payload = null;
    try { payload = JSON.parse(text); } catch { /* non-json */ }
    if (!res.ok) {
      const code = String(payload?.error ?? payload?.Code ?? "");
      const msg = String(payload?.error_description ?? payload?.Message ?? text.slice(0, 160));
      if (res.status === 400 || res.status === 401 || /invalid_grant|invalid_token|expired/i.test(code)) {
        if (!this.#disposed && epoch === this.#authEpoch) {
          clearOAuthSession(profile.site, this.#storeFile);
        }
        const err = new Error(`OAUTH_EXPIRED: 阿里云 OAuth 续期失效（${code || res.status}），请重新点击「授权登录」`);
        err.code = "OAUTH_EXPIRED";
        throw err;
      }
      throw new Error(`阿里云 OAuth 续期失败（HTTP ${res.status}）：${msg}`);
    }
    return parseOAuthTokenResponse(payload, refreshToken, this.#now());
  }

  async #exchangeSts(profile, accessToken, signal) {
    const res = await this.#fetch(`${profile.oauthBaseUrl}/v1/exchange`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(25_000)]) : AbortSignal.timeout(25_000),
    });
    const text = await res.text();
    let payload = null;
    try { payload = JSON.parse(text); } catch { /* non-json */ }
    if (!res.ok) {
      const code = String(payload?.error ?? payload?.Code ?? "");
      const msg = String(payload?.error_description ?? payload?.Message ?? text.slice(0, 160));
      const err = new Error(`阿里云 OAuth /v1/exchange 失败（HTTP ${res.status}）：${msg}`);
      if (res.status === 401 || res.status === 403 || /invalid_token|expired/i.test(code)) {
        err.kind = "AUTH_EXPIRED";
      }
      throw err;
    }
    return parseStsExchangeResponse(payload, this.#now());
  }

  async #exchangeAuthorizationCode({ profile, code, redirectUri, codeVerifier, signal }) {
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: profile.clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    });
    const reqSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000);
    const res = await this.#fetch(`${profile.oauthBaseUrl}/v1/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: form.toString(),
      redirect: "error",
      signal: reqSignal,
    });
    const text = await res.text();
    let payload = null;
    try { payload = JSON.parse(text); } catch { /* non-json */ }
    if (!res.ok) {
      const msg = payload?.error_description || payload?.Message || payload?.error || `HTTP ${res.status}`;
      throw new Error(`换取阿里云授权令牌失败：${msg}`);
    }
    const tokens = parseOAuthTokenResponse(payload, "", this.#now());
    const sts = await this.#exchangeSts(profile, tokens.accessToken, signal);
    const { cliAccessToken } = await generateCliAccessToken({
      accessKeyId: sts.accessKeyId,
      accessKeySecret: sts.accessKeySecret,
      securityToken: sts.securityToken,
      site: profile.site,
      fetchImpl: this.#fetch,
      signal,
    });
    return {
      ...tokens,
      sts,
      cliAccessToken,
      cliTokenFetchedAt: this.#now(),
    };
  }

  #startCallbackServer({ stateToken, codeVerifier, profile }) {
    return new Promise((resolve, reject) => {
      let handled = false;
      const httpServer = http.createServer(async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Connection", "close");
        if (req.method !== "GET") {
          res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8", Allow: "GET" });
          res.end("Method Not Allowed");
          return;
        }
        let parsed;
        try {
          parsed = new URL(req.url ?? "/", "http://127.0.0.1");
        } catch {
          res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Bad Request");
          return;
        }
        if (parsed.pathname !== "/oauth/callback") {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not Found");
          return;
        }
        if (handled || !this.#pending || this.#pending.stateToken !== stateToken) {
          res.writeHead(409, { "Content-Type": "text/html; charset=utf-8" });
          res.end(callbackHtml(false, "授权已结束", "本次授权会话已关闭，请返回 DeepSeek Harness。"));
          return;
        }
        const cbState = parsed.searchParams.get("state");
        const cbError = parsed.searchParams.get("error");
        const cbErrorDesc = parsed.searchParams.get("error_description") || "";
        const cbCode = parsed.searchParams.get("code") || "";

        if (cbState !== stateToken) {
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end(callbackHtml(false, "状态校验失败", "OAuth state 不匹配，已拒绝本次回调。"));
          return;
        }
        handled = true;
        const epoch = this.#pending.epoch ?? this.#authEpoch;
        const cbSignal = this.#pending.abort?.signal;
        if (cbError) {
          const desc = cbErrorDesc ? `${cbError}: ${cbErrorDesc}` : cbError;
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end(callbackHtml(false, "授权未完成", desc));
          if (!this.#disposed && epoch === this.#authEpoch && this.#pending?.stateToken === stateToken) {
            this.#finishPending({ state: "failed", message: `授权被拒绝：${desc}` });
          }
          return;
        }
        if (!cbCode) {
          res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
          res.end(callbackHtml(false, "缺少授权码", "回调参数中缺少 code，请重试。"));
          if (!this.#disposed && epoch === this.#authEpoch && this.#pending?.stateToken === stateToken) {
            this.#finishPending({ state: "failed", message: "OAuth 回调缺少 code" });
          }
          return;
        }

        const redirectUri = this.#pending.redirectUri;
        try {
          const session = await this.#exchangeAuthorizationCode({
            profile, code: cbCode, redirectUri, codeVerifier, signal: cbSignal,
          });
          if (this.#disposed || epoch !== this.#authEpoch || this.#pending?.stateToken !== stateToken) {
            res.writeHead(409, { "Content-Type": "text/html; charset=utf-8" });
            res.end(callbackHtml(false, "授权已结束", "本次授权会话已关闭或已退出，请返回 DeepSeek Harness。"));
            return;
          }
          const saved = saveOAuthSession(profile.site, session, this.#storeFile);
          if (!saved) {
            throw new Error("本地保存 OAuth 凭据失败，请检查 ~/.dsh 目录权限");
          }
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(callbackHtml(true, "阿里云百炼授权成功", "已获取自动续期授权凭据，可以关闭本页面并返回 DeepSeek Harness。"));
          this.#finishPending({ state: "authorized", message: "授权成功", site: profile.site });
          if (!this.#disposed && epoch === this.#authEpoch && typeof this.#onSuccess === "function") {
            Promise.resolve(this.#onSuccess(session)).catch(() => {});
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (this.#disposed || epoch !== this.#authEpoch || this.#pending?.stateToken !== stateToken) {
            res.writeHead(409, { "Content-Type": "text/html; charset=utf-8" });
            res.end(callbackHtml(false, "授权已结束", "本次授权会话已关闭，请返回 DeepSeek Harness。"));
            return;
          }
          res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
          res.end(callbackHtml(false, "换取令牌失败", msg));
          this.#finishPending({ state: "failed", message: msg });
        }
      });

      httpServer.once("error", reject);
      httpServer.listen(0, "127.0.0.1", () => {
        httpServer.off("error", reject);
        httpServer.on("error", (err) => {
          this.#logger?.warn?.(`dsh-qwen-token-plan-full: OAuth 回调服务异常：${err instanceof Error ? err.message : String(err)}`);
        });
        const addr = httpServer.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        resolve({ httpServer, port });
      });
    });
  }

  #finishPending(result) {
    const cur = this.#pending;
    this.#pending = null;
    if (cur) {
      clearTimeout(cur.timer);
      try { cur.abort?.abort(); } catch { /* ignore */ }
      try { cur.server.closeIdleConnections?.(); } catch { /* ignore */ }
      try { cur.server.close(); } catch { /* ignore */ }
    }
    this.#lastResult = { ...result, at: this.#now() };
  }
}

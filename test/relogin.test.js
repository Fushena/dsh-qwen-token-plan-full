/**
 * 阿里云百炼免 Cookie / 免 dsh-chrome-bridge 额度鉴权端到端回归测试：
 *   1) 源码零 dsh-chrome-bridge / Cookie 依赖纪律检查；
 *   2) 阿里云 OpenAPI ACS3-HMAC-SHA256 签名与 GenerateCLIAccessToken（含国内站与国际站）；
 *   3) 官方 Aliyun OAuth 2.0 PKCE 回环回调全流程（防 state 伪造、换 STS + cliAccessToken、0600 原子落盘、自动触发刷新）；
 *   4) OAuth token/STS 过期自动用 refresh_token 静默续期；NotLogined / 401 准确判为 AUTH_EXPIRED；
 *   5) 静态 AK/SK 优先级高于 OAuth，全程零浏览器直连百炼 CLI 控制台网关获取套餐与权益额度。
 */
import test from "node:test";
import { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TMP = fs.mkdtempSync("/tmp/qwen-console-auth-");
const HOME = path.join(TMP, "home");
fs.mkdirSync(HOME, { mode: 0o700 });
process.env.DSH_HOME = HOME;

const here = path.dirname(fileURLToPath(import.meta.url));
const {
  signAcs3Request,
  generateCliAccessToken,
  QwenConsoleAuth,
  loadOAuthSession,
  saveOAuthSession,
  clearOAuthSession,
  SITE_PROFILES,
} = await import("../lib/console-auth.js");
const { fetchTierInfo, fetchEquityInfo, isAuthExpiredError } = await import("../lib/gateway.js");

after(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

test("plugin sources contain zero dsh-chrome-bridge or cookie-harvest dependencies", () => {
  assert.equal(fs.existsSync(path.join(here, "../lib/bridge-client.js")), false, "bridge-client.js 应已删除");
  assert.equal(fs.existsSync(path.join(here, "../lib/relogin.js")), false, "relogin.js 应已删除");
  for (const rel of ["../index.js", "../lib/gateway.js", "../lib/console-auth.js", "../lib/client.js"]) {
    const src = fs.readFileSync(path.join(here, rel), "utf8");
    assert.ok(!src.includes("dsh-bridge.sock"), `${rel} 不得引用 dsh-bridge.sock`);
    assert.ok(!src.includes("login_qianwenai_ticket"), `${rel} 不得依赖控制台 Cookie 票据`);
    assert.ok(!src.includes("BAILIAN_CONSOLE_COOKIE"), `${rel} 不得读取 BAILIAN_CONSOLE_COOKIE`);
    assert.ok(!src.includes("fetchSecToken"), `${rel} 不得调用 fetchSecToken`);
  }
});

test("signAcs3Request and generateCliAccessToken sign domestic/international requests properly", async () => {
  const fixedNow = new Date("2026-12-16T12:00:00.000Z");
  const signed = signAcs3Request({
    accessKeyId: "LTAI-unit",
    accessKeySecret: "SEC-unit",
    securityToken: "STS-unit",
    action: "GenerateCLIAccessToken",
    version: "2026-02-10",
    host: "modelstudio.cn-beijing.aliyuncs.com",
    pathname: "/modelstudio/cli/generateAccessToken",
    method: "POST",
    body: "",
    now: fixedNow,
    nonce: "nonce-123",
  });
  assert.equal(signed.url, "https://modelstudio.cn-beijing.aliyuncs.com/modelstudio/cli/generateAccessToken");
  assert.equal(signed.headers["x-acs-action"], "GenerateCLIAccessToken");
  assert.equal(signed.headers["x-acs-version"], "2026-02-10");
  assert.equal(signed.headers["x-acs-security-token"], "STS-unit");
  assert.match(signed.headers.authorization, /^ACS3-HMAC-SHA256 Credential=LTAI-unit,SignedHeaders=content-type;host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-security-token;x-acs-signature-nonce;x-acs-version,Signature=[a-f0-9]{64}$/);

  let seenUrl = "";
  const { cliAccessToken } = await generateCliAccessToken({
    accessKeyId: "LTAI-intl",
    accessKeySecret: "SEC-intl",
    site: "international",
    fetchImpl: async (url) => {
      seenUrl = String(url);
      return new Response(JSON.stringify({ cliAccessToken: "cli-tok-intl" }), { status: 200 });
    },
  });
  assert.equal(cliAccessToken, "cli-tok-intl");
  assert.equal(seenUrl, "https://modelstudio.ap-southeast-1.aliyuncs.com/modelstudio/cli/generateAccessToken");
});

test("QwenConsoleAuth runs full Aliyun OAuth 2.0 PKCE loopback flow, rejects forged state, persists 0600, and calls CLI gateway", async () => {
  const storeFile = path.join(HOME, "qwen-oauth-flow.json");
  let openedUrl = null;
  let onSuccessTriggered = 0;

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u === "https://oauth.aliyun.com/v1/token") {
      const form = new URLSearchParams(String(init.body ?? ""));
      assert.equal(form.get("grant_type"), "authorization_code");
      assert.equal(form.get("client_id"), SITE_PROFILES.domestic.clientId);
      assert.equal(form.get("code"), "ali-code-123");
      assert.ok(form.get("code_verifier"));
      return new Response(JSON.stringify({
        access_token: "oauth-at-1",
        refresh_token: "oauth-rt-1",
        expires_in: 3600,
      }), { status: 200 });
    }
    if (u === "https://oauth.aliyun.com/v1/exchange") {
      assert.equal(init.headers.authorization, "Bearer oauth-at-1");
      return new Response(JSON.stringify({
        AccessKeyId: "STS-AK-1",
        AccessKeySecret: "STS-SK-1",
        SecurityToken: "STS-TOK-1",
        Expiration: new Date(Date.now() + 3600_000).toISOString(),
      }), { status: 200 });
    }
    if (u === "https://modelstudio.cn-beijing.aliyuncs.com/modelstudio/cli/generateAccessToken") {
      assert.equal(init.headers["x-acs-security-token"], "STS-TOK-1");
      return new Response(JSON.stringify({ cliAccessToken: "cli-bearer-1" }), { status: 200 });
    }
    if (u.startsWith("https://bailian-cs.console.aliyun.com/cli/api.json")) {
      assert.equal(init.headers.authorization, "Bearer cli-bearer-1");
      assert.equal(init.headers.cookie, undefined, "CLI 网关绝不发 Cookie");
      if (u.includes("usage")) {
        return new Response(JSON.stringify({
          data: { DataV2: { data: { success: true, code: "SUCCESS", data: { per1MonthPercentage: 0.25, per1MonthResetTime: Date.now() + 86400_000 } } } },
        }), { status: 200 });
      }
      if (u.includes("quota-config")) {
        return new Response(JSON.stringify({
          data: { DataV2: { data: { success: true, code: "SUCCESS", data: { pro: { five_hour: 12000, monthly: 180000 } } } } },
        }), { status: 200 });
      }
      if (u.includes("subscription")) {
        return new Response(JSON.stringify({
          data: { DataV2: { data: { success: true, code: "SUCCESS", data: { specCode: "pro", remainingDays: 21 } } } },
        }), { status: 200 });
      }
      if (u.includes("queryTokenPlanEquityInfo")) {
        return new Response(JSON.stringify({
          data: { DataV2: { data: { success: true, data: { tokenPlanEquityInfos: [{ equityType: "tokenplan_harnesstool_image_generation", availableQuota: 48, totalQuota: 50 }] } } } },
        }), { status: 200 });
      }
    }
    throw new Error(`unexpected fetch: ${u}`);
  };

  let doneResolve;
  const donePromise = new Promise((r) => { doneResolve = r; });

  const auth = new QwenConsoleAuth({
    fetchImpl: mockFetch,
    storeFile,
    openBrowser: async (url) => { openedUrl = url; return true; },
    onSuccess: async () => { onSuccessTriggered += 1; doneResolve(); },
  });

  try {
    const started = await auth.start({ openBrowser: true });
    assert.equal(started.ok, true);
    assert.equal(started.state, "waiting");
    const parsed = new URL(openedUrl);
    assert.equal(parsed.origin, "https://signin.aliyun.com");
    assert.equal(parsed.searchParams.get("client_id"), SITE_PROFILES.domestic.clientId);
    assert.equal(parsed.searchParams.get("scope"), "openid /internal/bailian/cli");
    const redirectUri = parsed.searchParams.get("redirect_uri");
    const state = parsed.searchParams.get("state");

    // 拒绝错误 state
    const bad = await fetch(`${redirectUri}?code=x&state=forged`);
    assert.equal(bad.status, 400);
    assert.equal(auth.state().state, "waiting");

    // 正确回调完成授权
    const ok = await fetch(`${redirectUri}?code=ali-code-123&state=${encodeURIComponent(state)}`);
    assert.equal(ok.status, 200);
    await donePromise;
    assert.equal(onSuccessTriggered, 1);

    // 验证 0600 落盘
    const st = fs.statSync(storeFile);
    assert.equal(st.mode & 0o777, 0o600);
    assert.equal(loadOAuthSession("domestic", storeFile)?.refreshToken, "oauth-rt-1");

    // 通过无 Cookie CLI 网关拉取套餐与权益
    const cli = await auth.resolveCliSession();
    assert.equal(cli.token, "cli-bearer-1");
    assert.equal(cli.source, "oauth");

    const tier = await fetchTierInfo({ token: cli.token, site: cli.site, region: cli.region, gatewayOrigin: cli.gatewayOrigin, fetchImpl: mockFetch });
    assert.equal(tier.specCode, "pro");
    assert.equal(tier.usage.per1MonthPercentage, 0.25);
    assert.equal(tier.subscription.remainingDays, 21);

    const equities = await fetchEquityInfo({ token: cli.token, site: cli.site, region: cli.region, gatewayOrigin: cli.gatewayOrigin, fetchImpl: mockFetch });
    assert.deepEqual(equities, [{ key: "image_generation", unit: "张", available: 48, total: 50 }]);
  } finally {
    auth.dispose();
  }
});

test("QwenConsoleAuth silently renews expired OAuth tokens via refresh_token and detects NotLogined as AUTH_EXPIRED", async () => {
  const storeFile = path.join(HOME, "qwen-oauth-renew.json");
  clearOAuthSession(null, storeFile);
  saveOAuthSession("domestic", {
    accessToken: "expired-at",
    refreshToken: "rt-live",
    accessTokenExpiresAt: Date.now() - 10_000,
    sts: { accessKeyId: "old", accessKeySecret: "old", securityToken: "old", expiresAt: Date.now() - 10_000 },
    cliAccessToken: "old-cli",
    cliTokenFetchedAt: Date.now() - 3600_000,
  }, storeFile);

  let refreshed = 0;
  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u === "https://oauth.aliyun.com/v1/token") {
      refreshed += 1;
      const form = new URLSearchParams(String(init.body ?? ""));
      assert.equal(form.get("grant_type"), "refresh_token");
      assert.equal(form.get("refresh_token"), "rt-live");
      return new Response(JSON.stringify({ access_token: "fresh-at", refresh_token: "rt-next", expires_in: 3600 }), { status: 200 });
    }
    if (u === "https://oauth.aliyun.com/v1/exchange") {
      return new Response(JSON.stringify({
        AccessKeyId: "STS-AK-2",
        AccessKeySecret: "STS-SK-2",
        SecurityToken: "STS-TOK-2",
        Expiration: new Date(Date.now() + 3600_000).toISOString(),
      }), { status: 200 });
    }
    if (u.includes("/modelstudio/cli/generateAccessToken")) {
      return new Response(JSON.stringify({ cliAccessToken: "cli-fresh-2" }), { status: 200 });
    }
    if (u.includes("/cli/api.json")) {
      return new Response(JSON.stringify({ data: { success: false, errorCode: "BailianGateway.Login.NotLogined" } }), { status: 200 });
    }
    throw new Error(`unexpected: ${u}`);
  };

  const auth = new QwenConsoleAuth({ fetchImpl: mockFetch, storeFile });
  try {
    const cli = await auth.resolveCliSession();
    assert.equal(refreshed, 1);
    assert.equal(cli.token, "cli-fresh-2");
    assert.equal(loadOAuthSession("domestic", storeFile)?.refreshToken, "rt-next");

    await assert.rejects(
      () => fetchTierInfo({ token: cli.token, fetchImpl: mockFetch }),
      (err) => isAuthExpiredError(err),
    );
  } finally {
    auth.dispose();
  }
});

test("Static AK/SK takes priority over OAuth for headless zero-browser quota sync", async () => {
  const fakeCtx = {
    credentials: {
      resolve: async (ref) => {
        if (String(ref).includes("ALIBABA_CLOUD_ACCESS_KEY_ID")) return { value: "LTAI-static" };
        if (String(ref).includes("ALIBABA_CLOUD_ACCESS_KEY_SECRET")) return { value: "SEC-static" };
        return null;
      },
    },
  };
  let genCalls = 0;
  const mockFetch = async (url, init = {}) => {
    if (String(url).includes("/modelstudio/cli/generateAccessToken")) {
      genCalls += 1;
      assert.match(String(init.headers.authorization), /^ACS3-HMAC-SHA256 Credential=LTAI-static,/);
      assert.equal(init.headers["x-acs-security-token"], undefined);
      return new Response(JSON.stringify({ cliAccessToken: "cli-aksk-tok" }), { status: 200 });
    }
    throw new Error(`unexpected: ${url}`);
  };

  const auth = new QwenConsoleAuth({ ctx: fakeCtx, fetchImpl: mockFetch, storeFile: path.join(HOME, "unused-oauth.json") });
  try {
    const cli1 = await auth.resolveCliSession();
    const cli2 = await auth.resolveCliSession();
    assert.equal(cli1.source, "aksk");
    assert.equal(cli1.token, "cli-aksk-tok");
    assert.equal(cli2.token, "cli-aksk-tok");
    assert.equal(genCalls, 1, "内存缓存期内不应重复调用 GenerateCLIAccessToken");
    const st = await auth.authState();
    assert.equal(st.mode, "aksk");
  } finally {
    auth.dispose();
  }
});

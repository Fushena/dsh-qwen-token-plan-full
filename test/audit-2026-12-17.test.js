/**
 * 2026-12-17 全面审计回归测试（覆盖全部 P0 / P1 / P2 修复项）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { validateApiKeyValue } from "../lib/credential-route.js";
import {
  isPrivateHostLiteral,
  assertDownloadUrl,
  download,
  registerMediaTools,
  extractMcpImages,
} from "../lib/media-tools.js";
import {
  QwenConsoleAuth,
  resolveStaticAliyunAccessKey,
  openSystemBrowser,
  loadOAuthSession,
  saveOAuthSession,
  clearOAuthSession,
} from "../lib/console-auth.js";
import { fetchTierInfo, fetchServiceQuotas, isAuthExpiredError } from "../lib/gateway.js";
import { HarnessBudget } from "../lib/budget.js";
import { registerEquityMcp } from "../lib/mcp-equity.js";
import { buildInput } from "../lib/content.js";
import { buildChatRequestBody, chatToDshChunks } from "../lib/chat.js";
import { responsesToDshChunks } from "../lib/responses-sse.js";
import { DynamicCatalog } from "../lib/catalog.js";
import { clearProbeCache, probeModelCapabilities } from "../lib/capability-probe.js";
import { QwenTokenPlanAdapter } from "../lib/adapter.js";
import { derivePromptCacheKey, resolveReasoningEffort } from "../lib/harness.js";
import { shouldBypassProxy } from "../lib/proxy.js";
import { resolveApiKey } from "../lib/apikey.js";
import { prepareRequestImages } from "../lib/image-policy.js";
import applyPlugin from "../index.js";
import { isolateHome } from "./home.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const enc = new TextEncoder();
const sseStream = (events) => new ReadableStream({
  start(c) {
    c.enqueue(enc.encode(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")));
    c.close();
  },
});

// ---------------------------------------------------------------------------
// P0 #1: Base64 secret ending in = / == vs real KEY=value
// ---------------------------------------------------------------------------
test("P0-1: validateApiKeyValue accepts Base64 secrets ending in = / == while rejecting KEY=value", () => {
  assert.deepEqual(validateApiKeyValue("YWJjZGVmZ2hpamtsbW5vcA="), { ok: true, value: "YWJjZGVmZ2hpamtsbW5vcA=" });
  assert.deepEqual(validateApiKeyValue("AbCdEf123456=="), { ok: true, value: "AbCdEf123456==" });
  assert.deepEqual(validateApiKeyValue("abc_123="), { ok: true, value: "abc_123=" });

  for (const bad of ["KEY=value", "ALIBABA_CLOUD_ACCESS_KEY_SECRET=AbCd==", "FOO=bar=baz"]) {
    const res = validateApiKeyValue(bad);
    assert.equal(res.ok, false, `must reject ${bad}`);
    assert.equal(res.code, "env_assignment");
  }

  const clientSrc = fs.readFileSync(path.join(ROOT, "lib/client.js"), "utf8");
  assert.ok(clientSrc.includes("/^[A-Za-z_][A-Za-z0-9_]*=(?!=*$)/.test(value)"), "client.js validateKeyDraft must use same regex");
});

// ---------------------------------------------------------------------------
// P0 #2: SSRF IPv6, empty hostname fail-closed, credentialed URLs, DNS abort
// ---------------------------------------------------------------------------
test("P0-2: SSRF blocks 64:ff9b:1::/48, 2002::/16, 2001::/32, empty host, credentialed URLs, and aborts hung DNS", async (t) => {
  for (const blocked of [
    "64:ff9b:1::1",
    "[64:ff9b:1::7f00:1]",
    "2002:7f00:1::1",
    "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "",
    "   ",
  ]) {
    assert.equal(isPrivateHostLiteral(blocked), true, `must block ${JSON.stringify(blocked)}`);
  }
  assert.equal(isPrivateHostLiteral("2606:4700::1111"), false);
  assert.equal(isPrivateHostLiteral("2001:4860:4860::8888"), false);

  // assertDownloadUrl must remain synchronous & reject credentials without leaking them
  const okUrl = assertDownloadUrl("https://cdn.example.com/a.png");
  assert.equal(okUrl.hostname, "cdn.example.com");

  assert.throws(
    () => assertDownloadUrl("https://myuser:supersecret@cdn.example.com/a.png"),
    (err) => !err.message.includes("myuser") && !err.message.includes("supersecret") && /凭据/.test(err.message),
  );
  assert.throws(
    () => assertDownloadUrl("http://myuser:supersecret@cdn.example.com/a.png"),
    (err) => !err.message.includes("myuser") && !err.message.includes("supersecret"),
  );

  // Hung DNS lookup must respect AbortSignal
  t.mock.method(dns.promises, "lookup", () => new Promise(() => {}));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qtpf-dns-abort-"));
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error("dns-aborted-by-test")), 25);
  try {
    await assert.rejects(
      () => download(async () => new Response("ok"), "https://hung.example.com/a.png", dir, "p", "png", ac.signal),
      /dns-aborted-by-test|取消/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// P1 #3, #4, #5: QwenConsoleAuth concurrency, epoch, persistence, STS retry,
//                refresh serialization, paired AK/SK, .env parsing, browser open
// ---------------------------------------------------------------------------
test("P1-3: QwenConsoleAuth coalesces concurrent start(), prevents logout resurrection, fails on save error, persists rotated refresh_token, recovers cached STS AUTH_EXPIRED, and serializes refresh", async () => {
  const { home, restore } = isolateHome("qtpf-auth-p1-");
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(home, ".dsh");
  try {
    // 1) Concurrent start() coalescing & dispose race
    {
      let openCount = 0;
      const storeFile = path.join(home, ".dsh", "oauth-coalesce.json");
      const auth = new QwenConsoleAuth({
        storeFile,
        openBrowser: async () => {
          openCount += 1;
          await new Promise((r) => setTimeout(r, 20));
          return true;
        },
      });
      const [r1, r2] = await Promise.all([auth.start({ openBrowser: true }), auth.start({ openBrowser: true })]);
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      assert.equal(r1.authorizeUrl, r2.authorizeUrl);
      assert.equal(openCount, 1);
      auth.dispose();
    }

    // 2) Logout mid-callback prevents session resurrection
    {
      const storeFile = path.join(home, ".dsh", "oauth-epoch.json");
      let releaseToken;
      let onSuccessCalls = 0;
      const auth = new QwenConsoleAuth({
        storeFile,
        openBrowser: async () => true,
        onSuccess: () => { onSuccessCalls += 1; },
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes("/v1/token")) {
            await new Promise((r) => { releaseToken = r; });
            return new Response(JSON.stringify({ access_token: "at-late", refresh_token: "rt-late", expires_in: 3600 }), { status: 200 });
          }
          if (u.includes("/v1/exchange")) {
            return new Response(JSON.stringify({
              AccessKeyId: "ak", AccessKeySecret: "sk", SecurityToken: "st",
              Expiration: new Date(Date.now() + 3600_000).toISOString(),
            }), { status: 200 });
          }
          return new Response(JSON.stringify({ cliAccessToken: "cli-late" }), { status: 200 });
        },
      });
      const started = await auth.start({ openBrowser: false });
      const parsed = new URL(started.authorizeUrl);
      const cbUrl = `${parsed.searchParams.get("redirect_uri")}?code=c1&state=${encodeURIComponent(parsed.searchParams.get("state"))}`;
      const cbPromise = fetch(cbUrl);
      await new Promise((r) => setTimeout(r, 30));
      auth.logout();
      releaseToken?.();
      const cbRes = await cbPromise;
      assert.equal(cbRes.status, 409, "logged-out callback must return 409, not 200");
      assert.equal(loadOAuthSession("domestic", storeFile), null, "late callback must not resurrect logged-out session");
      assert.equal(onSuccessCalls, 0);
      auth.dispose();
    }

    // 3) Callback write failure throws instead of returning HTTP 200
    {
      // Point storeFile to an existing directory so renameSync fails
      const unwritableTarget = path.join(home, ".dsh", "oauth-dir-collision");
      fs.mkdirSync(unwritableTarget, { recursive: true });
      const auth = new QwenConsoleAuth({
        storeFile: unwritableTarget,
        openBrowser: async () => true,
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes("/v1/token")) {
            return new Response(JSON.stringify({ access_token: "at", refresh_token: "rt", expires_in: 3600 }), { status: 200 });
          }
          if (u.includes("/v1/exchange")) {
            return new Response(JSON.stringify({
              AccessKeyId: "ak", AccessKeySecret: "sk", SecurityToken: "st",
              Expiration: new Date(Date.now() + 3600_000).toISOString(),
            }), { status: 200 });
          }
          return new Response(JSON.stringify({ cliAccessToken: "cli-1" }), { status: 200 });
        },
      });
      const started = await auth.start({ openBrowser: false });
      const parsed = new URL(started.authorizeUrl);
      const cbUrl = `${parsed.searchParams.get("redirect_uri")}?code=c1&state=${encodeURIComponent(parsed.searchParams.get("state"))}`;
      const cbRes = await fetch(cbUrl);
      assert.equal(cbRes.status, 500, "saveOAuthSession failure must return HTTP 500");
      assert.equal(auth.state().state, "failed");
      auth.dispose();
    }

    // 4) Rotated refresh_token persisted immediately even if /v1/exchange fails
    {
      const storeFile = path.join(home, ".dsh", "oauth-rotate.json");
      saveOAuthSession("domestic", {
        accessToken: "expired-at",
        refreshToken: "rt-1",
        accessTokenExpiresAt: Date.now() - 10_000,
      }, storeFile);
      const auth = new QwenConsoleAuth({
        storeFile,
        fetchImpl: async (url) => {
          if (String(url).includes("/v1/token")) {
            return new Response(JSON.stringify({ access_token: "at-2", refresh_token: "rt-2-rotated", expires_in: 3600 }), { status: 200 });
          }
          if (String(url).includes("/v1/exchange")) {
            return new Response("upstream error", { status: 500 });
          }
          throw new Error(`unexpected ${url}`);
        },
      });
      await assert.rejects(() => auth.resolveCliSession(), /exchange/);
      assert.equal(loadOAuthSession("domestic", storeFile)?.refreshToken, "rt-2-rotated", "rotated refresh_token must survive downstream STS failure");
      auth.dispose();
    }

    // 5) Cached STS AUTH_EXPIRED self-heals by re-exchanging STS & retrying GenerateCLIAccessToken once
    {
      const storeFile = path.join(home, ".dsh", "oauth-sts-heal.json");
      saveOAuthSession("domestic", {
        accessToken: "valid-at",
        refreshToken: "rt-1",
        accessTokenExpiresAt: Date.now() + 3600_000,
        sts: {
          accessKeyId: "STS-OLD",
          accessKeySecret: "SK-OLD",
          securityToken: "TOK-OLD",
          expiresAt: Date.now() + 3600_000,
        },
        cliAccessToken: "expired-cli",
        cliTokenFetchedAt: Date.now() - 3600_000,
      }, storeFile);
      let exchangeCalls = 0;
      let cliCalls = 0;
      const auth = new QwenConsoleAuth({
        storeFile,
        fetchImpl: async (url, init = {}) => {
          const u = String(url);
          if (u.includes("/modelstudio/cli/generateAccessToken")) {
            cliCalls += 1;
            if (init.headers["x-acs-security-token"] === "TOK-OLD") {
              return new Response(JSON.stringify({ Code: "InvalidSecurityToken.Expired", Message: "revoked" }), { status: 403 });
            }
            return new Response(JSON.stringify({ cliAccessToken: "cli-healed" }), { status: 200 });
          }
          if (u.includes("/v1/exchange")) {
            exchangeCalls += 1;
            return new Response(JSON.stringify({
              AccessKeyId: "STS-NEW", AccessKeySecret: "SK-NEW", SecurityToken: "TOK-NEW",
              Expiration: new Date(Date.now() + 3600_000).toISOString(),
            }), { status: 200 });
          }
          throw new Error(`unexpected ${u}`);
        },
      });
      const res = await auth.resolveCliSession();
      assert.equal(res.token, "cli-healed");
      assert.equal(exchangeCalls, 1);
      assert.equal(cliCalls, 2);
      auth.dispose();
    }

    // 6) Concurrent :normal + :force serialize OAuth refresh per site (no double-spend of rotating refresh_token)
    {
      const storeFile = path.join(home, ".dsh", "oauth-serial.json");
      saveOAuthSession("domestic", {
        accessToken: "expired-at",
        refreshToken: "rt-single-use",
        accessTokenExpiresAt: Date.now() - 10_000,
      }, storeFile);
      let refreshCalls = 0;
      const auth = new QwenConsoleAuth({
        storeFile,
        fetchImpl: async (url) => {
          const u = String(url);
          if (u.includes("/v1/token")) {
            refreshCalls += 1;
            await new Promise((r) => setTimeout(r, 30));
            return new Response(JSON.stringify({ access_token: "at-fresh", refresh_token: "rt-next", expires_in: 3600 }), { status: 200 });
          }
          if (u.includes("/v1/exchange")) {
            return new Response(JSON.stringify({
              AccessKeyId: "STS-AK", AccessKeySecret: "STS-SK", SecurityToken: "STS-TOK",
              Expiration: new Date(Date.now() + 3600_000).toISOString(),
            }), { status: 200 });
          }
          return new Response(JSON.stringify({ cliAccessToken: "cli-tok" }), { status: 200 });
        },
      });
      const [s1, s2] = await Promise.all([
        auth.resolveCliSession({ forceRefresh: false }),
        auth.resolveCliSession({ forceRefresh: true }),
      ]);
      assert.equal(refreshCalls, 1, "concurrent normal+force must not double-spend rotating refresh_token");
      assert.equal(s1.token, "cli-tok");
      assert.equal(s2.token, "cli-tok");
      auth.dispose();
    }
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    restore();
  }
});

test("P1-4 & P1-5: paired AK/SK resolution, .env inline comment/last-win/cache, and openSystemBrowser safety", async () => {
  const { home, restore } = isolateHome("qtpf-env-p1-");
  const prevDshHome = process.env.DSH_HOME;
  const dshDir = path.join(home, ".dsh");
  fs.mkdirSync(dshDir, { recursive: true });
  process.env.DSH_HOME = dshDir;
  const savedEnv = {
    ALIBABA_CLOUD_ACCESS_KEY_ID: process.env.ALIBABA_CLOUD_ACCESS_KEY_ID,
    ALIBABA_CLOUD_ACCESS_KEY_SECRET: process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET,
    BAILIAN_ACCESS_KEY_ID: process.env.BAILIAN_ACCESS_KEY_ID,
    BAILIAN_ACCESS_KEY_SECRET: process.env.BAILIAN_ACCESS_KEY_SECRET,
  };
  for (const k of Object.keys(savedEnv)) delete process.env[k];
  try {
    // Half-set primary AK must NOT pair with fallback BAILIAN SK
    const halfCreds = {
      ALIBABA_CLOUD_ACCESS_KEY_ID: "LTAI-primary",
      BAILIAN_ACCESS_KEY_SECRET: "SEC-other-account",
    };
    const fakeCtxHalf = { credentials: { resolve: async (ref) => (halfCreds[String(ref)] ? { value: halfCreds[String(ref)] } : null) } };
    assert.equal(await resolveStaticAliyunAccessKey(fakeCtxHalf), null, "half-set primary pair must stop instead of cross-pairing");

    // .env inline comments + duplicate key last-wins + fallback pair when primary unset
    const envFile = path.join(dshDir, ".env");
    fs.writeFileSync(envFile, [
      "BAILIAN_ACCESS_KEY_ID=old-id # first",
      "BAILIAN_ACCESS_KEY_ID=LTAI-new-id # second wins",
      'BAILIAN_ACCESS_KEY_SECRET="sec#with#hash" # quoted keeps hash',
    ].join("\n"), "utf8");
    const pair = await resolveStaticAliyunAccessKey(null);
    assert.deepEqual(pair, { accessKeyId: "LTAI-new-id", accessKeySecret: "sec#with#hash", source: "aksk" });

    // Updating .env invalidates mtime/size cache
    fs.writeFileSync(envFile, [
      "BAILIAN_ACCESS_KEY_ID=LTAI-updated-id-2",
      "BAILIAN_ACCESS_KEY_SECRET=SEC-updated-2 # trailing comment",
    ].join("\n"), "utf8");
    const pair2 = await resolveStaticAliyunAccessKey(null);
    assert.deepEqual(pair2, { accessKeyId: "LTAI-updated-id-2", accessKeySecret: "SEC-updated-2", source: "aksk" });

    // openSystemBrowser rejects control chars and non-https URLs
    assert.equal(await openSystemBrowser("https://signin.aliyun.com/a\r\nb"), false);
    assert.equal(await openSystemBrowser("https://signin.aliyun.com/a\0b"), false);
    assert.equal(await openSystemBrowser("https://signin.aliyun.com/a\tb"), false);
    assert.equal(await openSystemBrowser("http://signin.aliyun.com/a"), false);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    restore();
  }
});

// ---------------------------------------------------------------------------
// P1 #6: gateway.js, budget.js, index.js
// ---------------------------------------------------------------------------
test("P1-6a: gateway HTTP 403 is not authExpired, redirect:error set, numeric string remainingDays accepted", async () => {
  const seenInits = [];
  await assert.rejects(
    () => fetchServiceQuotas({
      token: "tok",
      fetchImpl: async (_url, init) => {
        seenInits.push(init);
        return new Response(JSON.stringify({ code: "Forbidden.RAM", message: "no permission" }), { status: 403 });
      },
    }),
    (err) => !isAuthExpiredError(err),
  );
  assert.equal(seenInits[0]?.redirect, "error");

  const tier = await fetchTierInfo({
    token: "tok",
    fetchImpl: async (url, init) => {
      assert.equal(init.redirect, "error");
      const u = String(url);
      if (u.includes("usage")) {
        return new Response(JSON.stringify({ data: { DataV2: { data: { success: true, code: "SUCCESS", data: { per1MonthPercentage: 0.1, per1MonthResetTime: Date.now() + 86400_000 } } } } }), { status: 200 });
      }
      if (u.includes("quota-config")) {
        return new Response(JSON.stringify({ data: { DataV2: { data: { success: true, code: "SUCCESS", data: { pro: { five_hour: 12000, monthly: 180000 } } } } } }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: { DataV2: { data: { success: true, code: "SUCCESS", data: { specCode: "pro", remainingDays: "19" } } } } }), { status: 200 });
    },
  });
  assert.equal(tier.subscription.remainingDays, 19);
});

test("P1-6b: budget clearRemoteSnapshots, disabled serviceQuotaState, fractional/zero record, 0600 atomic .bak", () => {
  const { home, restore } = isolateHome("qtpf-budget-p1-");
  try {
    const filePath = path.join(home, ".dsh", "budget.json");
    const b = new HarnessBudget({ config: { tier: "standard" }, filePath });
    b.setTier({
      specCode: "pro",
      quota: { pro: { monthly: 180000, five_hour: 12000 } },
      usage: { per1MonthPercentage: 0.35, per1MonthResetTime: Date.now() + 86400_000 },
      subscription: { remainingDays: 12 },
    });
    b.setEquities([{ key: "search_pro", unit: "次", available: 490, total: 500 }]);
    b.setServiceQuotas([{ key: "search_pro", unit: "次", available: 100, total: 200, expiresAt: Date.now() + 86400_000 }]);

    // Verify 0600 on main and .bak
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(`${filePath}.bak`).mode & 0o777, 0o600);

    // Fractional count -> Math.ceil; <=0 -> no-op
    assert.equal(b.record("web_search", 0), null);
    assert.equal(b.record("web_search", -3), null);
    assert.equal(b.serviceQuotaState("search_pro")?.remaining, 100);
    b.record("web_search", 0.3);
    assert.equal(b.serviceQuotaState("search_pro")?.remaining, 99, "0 < count < 1 must ceil to 1");

    // clearRemoteSnapshots must clear both memory and disk without resurrecting
    b.clearRemoteSnapshots();
    assert.equal(b.status().equities, null);
    assert.deepEqual(b.status().serviceQuotas, []);
    assert.equal(b.status().tier.planUsagePercent, undefined);
    assert.equal(b.status().tier.remainingDays, undefined);
    const reloaded = new HarnessBudget({ config: { tier: "standard" }, filePath });
    assert.equal(reloaded.status().equities, null, "cleared snapshots must not resurrect on reload");
    assert.deepEqual(reloaded.status().serviceQuotas, []);

    // serviceQuotaState returns null when disabled
    const disabled = new HarnessBudget({ config: { harnessBudget: false }, filePath });
    disabled.setServiceQuotas([{ key: "search_pro", unit: "次", available: 10, total: 20, expiresAt: Date.now() + 86400_000 }]);
    assert.equal(disabled.serviceQuotaState("search_pro"), null);
  } finally {
    restore();
  }
});

test("P1-6c: index consoleSiteOf detects manual intl endpoint and POST /logout preserves active AK/SK", async (t) => {
  const { home, restore } = isolateHome("qtpf-index-p1-");
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(home, ".dsh");
  const prevFetch = globalThis.fetch;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const seenUrls = [];
  let failEquities = false;
  let failService = true;
  let serviceCalls = 0;
  let equityCalls = 0;
  let tierCalls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    seenUrls.push(u);
    if (u.includes("ListBailianFreetier")) {
      serviceCalls += 1;
      if (failService) return Response.json({
        code: "200", data: { success: false, httpStatus: 200, errorCode: "Bad Request", errorMsg: "Bad Request" }
      });
    }
    if (u.includes("queryTokenPlanEquityInfo")) {
      equityCalls += 1;
      if (failEquities) return new Response("offline", { status: 503 });
    }
    if (u.includes("subscription")) tierCalls += 1;
    if (u.includes("/modelstudio/cli/generateAccessToken")) {
      return new Response(JSON.stringify({ cliAccessToken: "cli-intl" }), { status: 200 });
    }
    if (u.includes("/cli/api.json")) {
      if (u.includes("usage")) return new Response(JSON.stringify({ data: { DataV2: { data: { success: true, code: "SUCCESS", data: { per1MonthPercentage: 0.2, per1MonthResetTime: Date.now() + 86400_000 } } } } }), { status: 200 });
      if (u.includes("quota-config")) return new Response(JSON.stringify({ data: { DataV2: { data: { success: true, code: "SUCCESS", data: { pro: { five_hour: 12000, monthly: 180000 } } } } } }), { status: 200 });
      if (u.includes("subscription")) return new Response(JSON.stringify({ data: { DataV2: { data: { success: true, code: "SUCCESS", data: { specCode: "pro", remainingDays: 20 } } } } }), { status: 200 });
      if (u.includes("queryTokenPlanEquityInfo")) return new Response(JSON.stringify({ data: { DataV2: { data: { success: true, data: { tokenPlanEquityInfos: [] } } } } }), { status: 200 });
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  };
  const cleanups = [];
  let routeHandler = null;
  const credsMap = {
    QWEN_TOKEN_PLAN_CN_API_KEY: "sk-sp-intl",
    ALIBABA_CLOUD_ACCESS_KEY_ID: "LTAI-active",
    ALIBABA_CLOUD_ACCESS_KEY_SECRET: "SEC-active",
  };
  const credentials = {
    resolve: async (ref) => (credsMap[String(ref)] ? { value: credsMap[String(ref)] } : null),
  };
  const webServer = {
    host: "127.0.0.1",
    protocol: "http",
    register(spec) { routeHandler = spec.handler; return () => {}; },
  };
  const ctx = {
    llm: { registerConfigurableProviders() {}, registerAdapter: () => () => {}, emitAdaptersUpdated() {} },
    effect(fn) { cleanups.push(fn()); },
    on: () => () => {},
    fiber: {},
    get: (k) => (k === "credentials" ? credentials : k === "webServer" ? webServer : undefined),
    credentials,
    interval: () => () => {},
    timeout: () => () => {},
    logger: { info() {}, warn() {}, debug() {} },
  };
  try {
    applyPlugin(ctx, {
      endpoint: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/responses",
      mediaTools: false,
      catalogFeed: false,
      proxy: "none",
      serviceQuotas: true,
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(seenUrls.some((u) => u.includes("bailian-singapore-cs.alibabacloud.com")), "manual intl endpoint must route console gateway to international site");

    // POST /logout while AK/SK is active must NOT clobber tier with fallback
    let statusCode = 0;
    let bodyText = "";
    await routeHandler(
      { method: "POST", url: "/qwen-token-plan-full/logout", headers: { host: "127.0.0.1:8080", origin: "http://127.0.0.1:8080" }, socket: { remoteAddress: "127.0.0.1" } },
      { writeHead(s) { statusCode = s; }, end(b) { bodyText = b; } },
    );
    assert.equal(statusCode, 200);
    const payload = JSON.parse(bodyText);
    assert.equal(payload.auth.mode, "aksk");
    assert.equal(payload.tier.source, "gateway", "POST /logout must not clobber active AK/SK tier");

    async function refresh(expected) {
      let response;
      await routeHandler(
        { method: "POST", url: "/qwen-token-plan-full/refresh", headers: { host: "127.0.0.1:8080", origin: "http://127.0.0.1:8080" }, socket: { remoteAddress: "127.0.0.1" } },
        { writeHead(s) { assert.equal(s, 200); }, end(b) { response = JSON.parse(b); } },
      );
      assert.deepEqual(response.refreshFailed.filter(k => k !== "models").sort(), expected);
      assert.deepEqual(Object.keys(response.refreshErrors).sort(), expected);
      for (const key of expected) assert.ok(response.refreshErrors[key]?.trim());
      assert.equal(response.tier.source, "gateway");
      return response;
    }

    // 启动首轮 ListBailianFreetier 返回 Bad Request 后进入 30 分钟单独退避
    const serviceCallsAfterBoot = serviceCalls;
    assert.equal(serviceCallsAfterBoot, 2, "启动与退出授权后各查询一次");

    const equityCallsBefore = equityCalls;
    const tierCallsBefore = tierCalls;
    now += 1_000;
    const serviceOnly = await refresh(["serviceQuotas"]);
    assert.equal(serviceOnly.serviceQuotaRetryAt, now - 1000 + 30 * 60_000);
    assert.equal(serviceCalls, serviceCallsAfterBoot, "Bad Request 退避期内不再请求服务免费额度");
    assert.ok(equityCalls > equityCallsBefore, "服务额度退避期间套餐权益仍继续刷新");
    assert.ok(tierCalls > tierCallsBefore, "服务额度退避期间套餐信息仍继续刷新");
    assert.match(serviceOnly.refreshErrors.serviceQuotas, /阿里云拒绝.*30 分钟后重试/);
    assert.equal(serviceOnly.equitiesFetchedAt, now);
    assert.ok(!JSON.stringify(serviceOnly).includes("Bad Request"));

    // 未满 30 分钟即使上游已恢复，服务额度仍保持退避，套餐与权益照常刷新
    failService = false;
    const equityCallsMid = equityCalls;
    const tierCallsMid = tierCalls;
    now += 29 * 60_000;
    const stillBackedOff = await refresh(["serviceQuotas"]);
    assert.equal(serviceCalls, serviceCallsAfterBoot, "未满 30 分钟仍跳过服务免费额度请求");
    assert.ok(equityCalls > equityCallsMid && tierCalls > tierCallsMid, "退避期内套餐与权益持续刷新");
    assert.equal(stillBackedOff.equitiesFetchedAt, now);
    assert.match(stillBackedOff.refreshErrors.serviceQuotas, /阿里云拒绝.*1 分钟后重试/);

    // 满 30 分钟退避到期后恢复服务额度请求，同时验证双向分离（仅权益失败）
    now += 60_000;
    failEquities = true;
    const equityOnly = await refresh(["equities"]);
    assert.equal(serviceCalls, serviceCallsAfterBoot + 1, "满 30 分钟后应恢复请求服务免费额度");
    assert.equal(equityOnly.equitiesFetchedAt, stillBackedOff.equitiesFetchedAt);
    assert.equal(equityOnly.serviceQuotasFetchedAt, now);

    // 双向分离（两者同失败），服务额度再次 Bad Request 重新进入 30 分钟退避
    now += 1_000;
    failService = true;
    const both = await refresh(["equities", "serviceQuotas"]);
    assert.equal(serviceCalls, serviceCallsAfterBoot + 2);
    assert.equal(both.serviceQuotasFetchedAt, equityOnly.serviceQuotasFetchedAt);
    assert.equal(both.equitiesFetchedAt, stillBackedOff.equitiesFetchedAt);
    assert.match(both.refreshErrors.serviceQuotas, /阿里云拒绝/);
    assert.ok(!JSON.stringify(both).includes("Bad Request"));

    // 再次满 30 分钟到期后两者全部恢复
    now += 30 * 60_000;
    failEquities = failService = false;
    const recovered = await refresh([]);
    assert.equal(recovered.serviceQuotaRetryAt, null);
    assert.equal(serviceCalls, serviceCallsAfterBoot + 3);
    assert.equal(recovered.equitiesFetchedAt, now);
    assert.equal(recovered.serviceQuotasFetchedAt, now);
  } finally {
    for (const c of cleanups.reverse()) { try { c?.(); } catch {} }
    globalThis.fetch = prevFetch;
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    restore();
  }
});

// ---------------------------------------------------------------------------
// P1 #7: mcp-equity.js cold-start tools, stale reaping, force unmount,
//        scoped visible(agent) + sibling load_tools, isError: true
// ---------------------------------------------------------------------------
test("P1-7: mcp-equity dynamic tools, stale pendingCalls reaping, forced unmount on missing key, sibling on-demand load, and isError handling", async () => {
  let fakeNow = 1_000_000;
  let toolsSvc = null; // absent at cold start
  let keyVal = "sk-payg-1";
  let remaining = 1;
  const registered = new Map();
  const guards = [];
  const ctx = {
    get: (k) => {
      if (k === "mcpManager") return { register: (n, cfg) => { registered.set(n, cfg); return () => registered.delete(n); }, list: () => [...registered.keys()].map((n) => ({ name: n, status: { state: "connected" } })) };
      if (k === "tools") return toolsSvc;
      if (k === "credentials") return { resolve: async () => (keyVal ? { value: keyVal } : null) };
      return undefined;
    },
    on: () => () => {},
    logger: { info() {}, warn() {}, debug() {} },
  };
  const budget = {
    enabled: true,
    equityState: () => ({ remaining, quota: 20, used: 20 - remaining }),
    serviceQuotaState: () => null,
    record: () => { remaining = Math.max(0, remaining - 1); },
  };
  const mcp = registerEquityMcp(ctx, {
    budget, mode: "TextGenerateImage", apiKeyEnv: "BAILIAN_PAYG_API_KEY", keyPresent: true, now: () => fakeNow,
  });
  try {
    mcp.refresh();
    assert.equal(guards.length, 0);

    // tools service arrives later (cold start)
    let loadedTarget = false;
    let returnIsError = false;
    const siblingDef = {
      name: "mcp__TextGenerateImage__image_edit",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ content: [] }),
    };
    const loaderDef = {
      name: "mcp__TextGenerateImage__load_tools",
      guidance: { text: () => "- image_edit: edit\n- text_to_image: generate" },
      execute: async (args) => { if (args.tools?.includes("text_to_image")) loadedTarget = true; },
    };
    const targetDef = {
      name: "mcp__TextGenerateImage__text_to_image",
      parameters: { type: "object", properties: { prompt: { type: "string" } } },
      execute: async () => (returnIsError
        ? { isError: true, content: [{ type: "text", text: "upstream denied" }] }
        : { content: [{ type: "text", text: '{"url":"https://img.example.com/ok.png"}' }] }),
    };
    toolsSvc = {
      guard: (fn) => { guards.push(fn); return () => {}; },
      // Unscoped definitions() only has siblingDef; scoped visible(agent) has loaderDef + loaded targetDef!
      definitions: () => [siblingDef],
      visible: () => {
        const m = new Map();
        m.set(siblingDef.name, siblingDef);
        m.set(loaderDef.name, loaderDef);
        if (loadedTarget) m.set(targetDef.name, targetDef);
        return m;
      },
    };
    await mcp.rearm();
    assert.equal(guards.length, 1, "tools.guard must attach lazily once tools becomes available");

    // 1) Sibling tool already loaded (defs.length > 0), target only in load_tools -> must auto-load!
    const pickTextToImage = (cands, defs) => {
      const idx = cands.findIndex((c) => c.name === "text_to_image");
      return idx >= 0 ? { rawName: cands[idx].name, definition: defs[idx] } : undefined;
    };
    const res = await mcp.callTool("TextGenerateImage", { agent: {} }, pickTextToImage, () => ({ prompt: "hi" }));
    assert.equal(loadedTarget, true, "must invoke load_tools even when sibling tool is already loaded");
    assert.equal(res.tool, "text_to_image");

    // 2) isError: true must throw descriptive Error
    returnIsError = true;
    await assert.rejects(
      () => mcp.callTool("TextGenerateImage", { agent: {} }, pickTextToImage, () => ({ prompt: "hi" })),
      /upstream denied/,
    );

    // 3) Stale pendingCalls reaped after toolCallTimeoutMs + 60s so exhausted service can unmount
    remaining = 1;
    guards[0]({ name: "mcp__TextGenerateImage__text_to_image", callId: "stuck-1", arguments: { n: 1 } });
    // Now remaining=0, in-flight stuck-1 blocks normal unmount before TTL
    mcp.refresh();
    assert.equal(registered.has("TextGenerateImage"), true, "fresh in-flight call delays unmount");
    fakeNow += 121_000; // > 60_000 + 60_000
    mcp.refresh();
    assert.equal(registered.has("TextGenerateImage"), false, "stale pending call must be reaped to allow unmount");

    // 4) !keyPresent force-unmounts even with active in-flight call
    remaining = 5;
    mcp.refresh();
    assert.equal(registered.has("TextGenerateImage"), true);
    guards[0]({ name: "mcp__TextGenerateImage__text_to_image", callId: "active-2", arguments: { n: 1 } });
    keyVal = "";
    await mcp.rearm();
    assert.equal(registered.has("TextGenerateImage"), false, "missing key must force unmount immediately");
  } finally {
    mcp.dispose();
  }
});

// ---------------------------------------------------------------------------
// P1 #8: media-tools saveInlineImage, disabled budget pre-check, video 429/5xx retry
// ---------------------------------------------------------------------------
test("P1-8: media-tools saveInlineImage validation, isError guard, disabled budget, and video transient HTTP retry", async (t) => {
  t.mock.method(dns.promises, "lookup", async () => [{ address: "93.184.216.34", family: 4 }]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qtpf-media-p1-"));
  try {
    assert.deepEqual(extractMcpImages({ isError: true, content: [{ type: "text", text: "https://a.com/x.png" }] }), { urls: [], inline: [] });

    const defs = [];
    const ctx = {
      tools: { register: (d) => { defs.push(d); return () => {}; } },
      get: (k) => (k === "workingDirectory" ? { ensure: async () => dir } : k === "credentials" ? { resolve: async () => ({ value: "sk-test" }) } : undefined),
    };
    let inlinePayload = "not-a-valid-png-payload";
    let pollAttempts = 0;
    const mcp = {
      usesEquity: () => true,
      refresh: () => {},
      callTool: async () => ({
        tool: "t2i",
        value: { content: [{ type: "image", data: inlinePayload, mimeType: "image/png" }] },
      }),
    };
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes("video-synthesis")) return Response.json({ output: { task_id: "vid-1", task_status: "PENDING" } });
      if (u.includes("/tasks/vid-1")) {
        pollAttempts += 1;
        if (pollAttempts === 1) return new Response("rate limited", { status: 429 });
        if (pollAttempts === 2) return new Response("server busy", { status: 503 });
        return Response.json({ output: { task_id: "vid-1", task_status: "SUCCEEDED", video_url: "https://cdn.example.com/v.mp4" } });
      }
      return new Response(Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]), { status: 200, headers: { "content-type": "video/mp4" } });
    };
    const disabledBudget = {
      enabled: false,
      equityState: () => ({ remaining: 0, quota: 20, used: 20, unit: "张" }),
      record: () => {},
    };
    const dispose = registerMediaTools(ctx, {
      apiKeyEnv: "K", pluginName: "test", origin: "https://api.example.com",
      imageModels: ["img"], videoModels: ["vid"], defaultImageModel: "img", defaultVideoModel: "vid",
      fetchImpl, budget: disabledBudget, mcp,
    });
    const imageTool = defs.find((d) => d.name === "qwen_generate_image");
    const videoTool = defs.find((d) => d.name === "qwen_generate_video");

    // Disabled budget skips pre-check -> enters MCP -> saveInlineImage rejects non-PNG magic bytes
    await assert.rejects(
      () => imageTool.execute({ prompt: "cat" }, { agent: {}, signal: new AbortController().signal }),
      /魔数/,
    );
    // Reject oversized base64 before decoding
    inlinePayload = "A".repeat(Math.ceil((10 * 1024 * 1024) / 3) * 4 + 16);
    await assert.rejects(
      () => imageTool.execute({ prompt: "cat" }, { agent: {}, signal: new AbortController().signal }),
      /大小上限/,
    );
    // Valid PNG base64 saves cleanly with no leftover .part files
    inlinePayload = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const savedImg = await imageTool.execute({ prompt: "cat" }, { agent: {}, signal: new AbortController().signal });
    assert.equal(savedImg.count, 1);
    assert.equal(fs.readdirSync(dir).filter((f) => f.includes(".part")).length, 0);

    // Video poll retries HTTP 429 & 503 and succeeds
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const vp = videoTool.execute({ prompt: "wave" }, { agent: {}, signal: new AbortController().signal });
    for (let i = 0; i < 4; i += 1) {
      await new Promise((r) => setImmediate(r));
      t.mock.timers.tick(10_000);
      await new Promise((r) => setImmediate(r));
    }
    const vres = await vp;
    assert.equal(pollAttempts, 3);
    assert.equal(vres.taskId, "vid-1");
    dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// P1 #9 & #10: content.js, chat.js, responses-sse.js
// ---------------------------------------------------------------------------
test("P1-9 & P1-10: assistant image projection, assistant file skip, metadata-only user turn, content_filter -> CONTENT_REFUSED, cache_creation_input_tokens, no empty text part", async () => {
  // content.js: assistant image projects to text handle instead of throwing
  const att = {
    imageHostPath: () => "/work/gen.png",
    readImage: async () => ({ data: Buffer.from("img"), mediaType: "image/png" }),
  };
  const respInput = await buildInput({
    messages: [
      { role: "user", content: [{ type: "text", text: "draw" }] },
      { role: "assistant", content: [{ type: "text", text: "done " }, { type: "image", attachment: { attachmentId: "a1" } }] },
    ],
  }, { id: "qwen4-max", input: ["text", "image"] }, att);
  assert.equal(respInput[1].content[0].text, "done [生成的图片：/work/gen.png]");

  // chat.js: assistant file skipped, metadata-only user message preserves active reasoning & emits no empty user, no empty text part with image
  const chatBody = await buildChatRequestBody({
    messages: [
      { role: "user", content: [{ type: "text", text: "" }, { type: "image", attachment: { attachmentId: "u1" } }] },
      { role: "assistant", content: [{ type: "reasoning", text: "KEEP_ME" }, { type: "file", path: "/a.txt" }, { type: "text", text: "hi" }] },
      { role: "user", content: [{ type: "tool-addition", tools: ["x"] }] },
    ],
  }, { id: "glm-5", reasoning: true, input: ["text", "image"] }, att);
  assert.equal(chatBody.messages.length, 2, "metadata-only user message must not emit empty user turn");
  assert.equal(chatBody.messages[0].content.some((p) => p.type === "text" && p.text === ""), false, "must not push empty text part alongside live image");
  assert.equal(chatBody.messages[1].reasoning_content, "KEEP_ME", "metadata-only user turn must not wipe active reasoning_content");

  // chat.js: content_filter -> CONTENT_REFUSED & cache_creation_input_tokens
  const chatChunks = [];
  for await (const c of chatToDshChunks(sseStream([
    { choices: [{ delta: { content: "x" }, finish_reason: "content_filter" }], usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 20 }, cache_creation_input_tokens: 30 } },
  ]))) chatChunks.push(c);
  const chatUsage = chatChunks.find((c) => c.type === "usage")?.usage;
  assert.equal(chatUsage?.cacheWriteTokens, 30);
  assert.equal(chatUsage?.inputTokens, 50);
  const chatFin = chatChunks.find((c) => c.type === "finish");
  assert.equal(chatFin?.reason?.failure?.code, "CONTENT_REFUSED");

  // responses-sse.js: response.incomplete content_filter -> CONTENT_REFUSED
  const respChunks = [];
  for await (const c of responsesToDshChunks(sseStream([
    { type: "response.incomplete", response: { incomplete_details: { reason: "content_filter" }, usage: { input_tokens: 5, output_tokens: 1 } } },
  ]))) respChunks.push(c);
  assert.equal(respChunks.find((c) => c.type === "finish")?.reason?.failure?.code, "CONTENT_REFUSED");
});

// ---------------------------------------------------------------------------
// P1 #11: catalog.js concurrent reprobe queuing & deferred cache clear
// ---------------------------------------------------------------------------
test("P1-11: catalog queues upgraded reprobe during plain refresh and preserves probe cache when /models fails", async () => {
  clearProbeCache();
  let releaseFirst;
  let modelsCalls = 0;
  let probeCalls = 0;
  let failModels = false;
  const creds = { resolve: async () => ({ value: "sk-test" }) };
  const cat = new DynamicCatalog({
    ctx: { credentials: creds, get: (k) => (k === "credentials" ? creds : undefined) },
    modelsUrl: "https://example.com/v1/models",
    apiKeyEnv: "K",
    pluginName: "test",
    fetchImpl: async (url) => {
      if (String(url).endsWith("/models")) {
        modelsCalls += 1;
        if (modelsCalls === 1) await new Promise((r) => { releaseFirst = r; });
        if (failModels) return new Response("down", { status: 500 });
        return new Response(JSON.stringify({ data: [{ id: "qwen-custom-p11" }] }), { status: 200 });
      }
      probeCalls += 1;
      return new Response('data: {"type":"response.created"}\n\n', { status: 200 });
    },
  });

  const p1 = cat.refresh();
  await new Promise((r) => setTimeout(r, 10));
  let starts = 0;
  const budget = () => { starts++; return AbortSignal.timeout(30_000); };
  const p2 = cat.refresh(budget, { reprobe: true, probeSignal: budget });
  assert.equal(starts, 0, "queued job must not start either timeout");
  assert.equal(cat.refreshStatus().state, "queued");
  releaseFirst();
  await Promise.all([p1, p2]);
  assert.equal(starts, 2, "both budgets start at dispatch");
  assert.equal(cat.refreshStatus().state, "completed");
  assert.equal(cat.refreshStatus().progress.percent, 100);
  assert.ok(cat.refreshStatus().probeRequests > 0);
  assert.equal(modelsCalls, 2, "upgraded reprobe:true must run follow-up refresh instead of being dropped");
  const probesAfterReprobe = probeCalls;
  assert.ok(probesAfterReprobe > 0);

  // Now fail /models with reprobe:true -> probe cache must NOT be wiped!
  failModels = true;
  assert.equal(await cat.refresh(undefined, { reprobe: true }), false);
  const cachedRes = await probeModelCapabilities("qwen-custom-p11", {
    endpoint: "https://example.com/v1/responses",
    key: "sk-test",
    fetchImpl: async () => { throw new Error("should hit preserved probe cache"); },
  });
  assert.ok(cachedRes, "probe cache must stay intact when /models fails");
});

// ---------------------------------------------------------------------------
// P2 #14-#19: adapter, harness, proxy, apikey, image-policy, client CSS/UX, pkg
// ---------------------------------------------------------------------------
test("P2: prompt_cache_key <=48, prepareCall snapshot no tear, alias aux downgrade, NO_PROXY, apikey ctx.credentials, image concurrency cap", async () => {
  const k1 = derivePromptCacheKey("sess-1", "dsh-qwen-token-plan-full");
  const k2 = derivePromptCacheKey("sess-1", "dsh-other-provider-name");
  assert.ok(k1.length <= 48, `prompt_cache_key length ${k1.length} must be <= 48`);
  assert.notEqual(k1, k2, "namespace must remain in hash input");

  // Alias-resolved auxiliary downgrade
  const aliasModel = {
    id: "qwen-alias-test",
    reasoning: true,
    reasoningEfforts: ["none", "low", "high"],
    reasoningAliases: { max: "high" },
    defaultReasoningEffort: "high",
  };
  assert.equal(resolveReasoningEffort({ purpose: "session-title", reasoningEffort: "max" }, aliasModel), "none");

  // prepareCall snapshot with catalogModel=undefined must not tear by re-reading live catalog
  let liveModel = undefined;
  let sentUrl = "";
  const adapter = new QwenTokenPlanAdapter({
    ctx: { credentials: { resolve: async () => ({ value: "sk-test" }) } },
    catalog: { snapshot: () => ({ models: [] }), find: () => liveModel },
    providerId: "qwen-token-plan-full",
    displayName: "Qwen",
    apiKeyEnv: "K",
    endpoint: "https://api.test/v1/responses",
    harnessMode: { mode: "none" },
    pluginName: "test",
    fetchImpl: async (url) => {
      sentUrl = String(url);
      return new Response(sseStream([
        { type: "response.output_item.added", output_index: 0, item: { type: "message" } },
        { type: "response.output_text.delta", output_index: 0, delta: "ok" },
        { type: "response.output_item.done", output_index: 0, item: { type: "message", content: [{ type: "output_text", text: "ok" }] } },
        { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } },
      ]), { status: 200 });
    },
  });
  const prepared = await adapter.prepareCall("qwen-token-plan-full", "dynamic-x");
  // Mutate catalog to transport:"chat" AFTER prepareCall
  liveModel = { id: "dynamic-x", transport: "chat", input: ["text"], maxTokens: 4096 };
  for await (const _ of prepared.stream({ model: "dynamic-x", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })) { /* drain */ }
  assert.equal(sentUrl, "https://api.test/v1/responses", "prepareCall snapshot with undefined catalogModel must not tear to mutated live catalog");

  // proxy.js NO_PROXY="" fallback to no_proxy
  assert.equal(shouldBypassProxy("https://internal.corp/api", { NO_PROXY: "", no_proxy: "internal.corp" }), true);

  // apikey.js supports ctx.credentials without ctx.get
  const key = await resolveApiKey({ credentials: { resolve: async () => ({ value: "sk-direct-cred" }) } }, "MY_KEY", "test");
  assert.equal(key, "sk-direct-cred");

  // image-policy concurrency cap (<= 6)
  let active = 0;
  let maxActive = 0;
  const msgs = [{
    role: "user",
    content: Array.from({ length: 12 }, (_, i) => ({
      type: "image",
      attachment: { attachmentId: `img-${i}`, width: 100, height: 100, mediaType: "image/png" },
    })),
  }];
  await prepareRequestImages(msgs, {
    model: { id: "v", input: ["text", "image"] },
    attachments: {
      async readImageRequest() {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
        return { data: Buffer.alloc(10), bytes: 10, width: 100, height: 100, mediaType: "image/png" };
      },
    },
  });
  assert.ok(maxActive <= 6, `image prep concurrency ${maxActive} must be <= 6`);
});

test("P1-12 & P1-13 & P2-19: client CSS/theme alignment, logout button, AbortSignal.timeout guard, package.json & README", () => {
  const clientSrc = fs.readFileSync(path.join(ROOT, "lib/client.js"), "utf8");
  assert.ok(clientSrc.includes("box-sizing:border-box"), ".qtpf-panel must set box-sizing:border-box");
  assert.ok(!clientSrc.includes("--dsw-font-mono"), "must replace undefined --dsw-font-mono");
  assert.ok(clientSrc.includes("--ds-font-family-code"), "must use --ds-font-family-code");
  assert.ok(!clientSrc.includes("font:13px/1 var("), "must not use CSS font shorthand with var()");
  assert.ok(clientSrc.includes("--dsw-alias-button-primary-fill"), "primary button must use --dsw-alias-button-primary-fill");
  assert.ok(clientSrc.includes("--dsw-alias-label-primary-foreground"), "primary button must use --dsw-alias-label-primary-foreground");
  assert.ok(clientSrc.includes(".qtpf-panel a.qtpf-btn"), "must raise specificity for panel links");
  assert.ok(clientSrc.includes(".qtpf-cfg h4.qtpf-cfg-title"), "must raise specificity for cfg h4");
  assert.ok(clientSrc.includes(".qtpf-cfg code.qtpf-cfg-code"), "must raise specificity for cfg code");
  assert.ok(clientSrc.includes("color-mix(in srgb,currentColor 14%,transparent)"), "tags must use color-mix with currentColor");
  assert.ok(!clientSrc.includes(".qtpf-bar.paused>i"), "dead .qtpf-bar.paused>i rule should be removed");
  assert.ok(clientSrc.includes("flex-wrap:wrap"), ".qtpf-login must wrap cleanly on 320px");
  assert.ok(clientSrc.includes('const LOGOUT = "/qwen-token-plan-full/logout"'), "LOGOUT route must be wired");
  assert.ok(clientSrc.includes("typeof AbortSignal.timeout === \"function\""), "AbortSignal.timeout must be feature-detected");
  assert.ok(clientSrc.includes("React.createElement(Panel,"), "Panel must be rendered via React.createElement");

  // Render LoginBlock with oauth mode in English to verify logout button & no Chinese fullwidth colon
  let factory;
  const states = [
    { enabled: true, auth: { mode: "oauth", login: { state: "failed", message: "boom" } }, tier: { specCode: "standard", monthlyCredits: 1000, planUsagePercent: 10, source: "gateway" }, paused: { any: false } },
    "plan",
    null,
    true,
    false,
    null,
  ];
  const React = {
    createElement: (type, props, ...children) => (typeof type === "function"
      ? type({ ...(props ?? {}), children: children.flat(Infinity) })
      : { type: String(type?.name ?? type), props: props ?? {}, children: children.flat(Infinity) }),
    Fragment: Symbol("Fragment"),
    useState: () => [states.shift(), () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: (v) => ({ current: v }),
  };
  new Function("window", "document", "navigator", "fetch", "setInterval", "clearInterval", "MutationObserver", "setTimeout", clientSrc)(
    { __ModuleLoader__: { load: ({ factory: f }) => { factory = f; } }, addEventListener() {}, removeEventListener() {}, innerWidth: 1280, innerHeight: 800 },
    undefined,
    { language: "en-US" },
    async () => ({ ok: true, status: 200, json: async () => ({}) }),
    () => 1, () => {}, undefined, () => 0,
  );
  const exports = factory((n) => (n === "react" ? React : {}));
  let entryComp;
  exports.apply({
    effect: (fn) => fn(),
    get: (k) => (k === "slots" ? { inject: (_n, fn) => { fn(); return () => {}; }, register: (_s, c) => { entryComp = c; return () => {}; } } : undefined),
    logger: { warn() {} },
  });
  const rendered = JSON.stringify(entryComp());
  assert.ok(rendered.includes("Sign out"), "OAuth mode must render Sign out button");
  assert.ok(rendered.includes("Authorization failed: boom"), "English error must use ASCII colon, not fullwidth ：");
  assert.ok(!rendered.includes("Authorization failed："), "English error must not contain fullwidth colon");

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.equal(pkg.peerDependenciesMeta?.["@deepseek-ai/cordis"]?.optional, true);

  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  assert.ok(readme.includes(`dsh-qwen-token-plan-full@${pkg.version}`) && !readme.includes("dsh-qwen-token-plan-full@0.7.12"));
  assert.ok(readme.includes("/qwen-token-plan-full/logout") && readme.includes("/qwen-token-plan-full/credentials"));
});

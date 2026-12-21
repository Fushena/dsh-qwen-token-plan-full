/**
 * dsh-qwen-token-plan-full 浏览器半边：输入行「权益」徽标 + 明细面板。
 *
 * - 「⚡ 权益」徽标只显示文字（有权益额度耗尽时变 ⚠ 橙色），点开权益面板：按当前等级
 *   列出 8 项套餐权益（联网搜索增强、垂类搜索、网页解析、代码解释器、语音合成、
 *   语音识别、图像生成、视频生成），行值 = 剩余/周期总额（配额 − 本周期调用次数）。
 * - 「◔ 套餐剩余」徽标点开套餐面板：剩余百分比大数字 + 等级、月配额、剩余 Credits、
 *   剩余天数、周期重置。两个徽标各自打开对应面板，不再共用。
 * - 弹层交互仿模型切换器：无按钮；点徽标打开并强制回源刷新，点弹层外（透明遮罩）关闭。
 * - 数据来自宿主路由 GET /qwen-token-plan-full/status（同源、只读），30s 轮询。
 * - 面板经 react-dom 的 createPortal 挂到 document.body 用 fixed 定位
 *   （宿主工具栏的 transform/backdrop-filter 会劫持 inline fixed 的包含块）。
 * - 样式经 <style data-plugin-css> effect 注入，重复挂载去重。
 * - locale 每次渲染时重取 <html lang>：宿主 locale 插件是异步写入的，apply 时可能还是空的。
 */
window.__ModuleLoader__.load({
  id: "dsh-qwen-token-plan-full",
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    const React = require("react");
    /** createPortal 在 react-dom 上（react 本体没有）；拿不到时面板退回内联渲染。 */
    let createPortal = null;
    try {
      const ReactDOM = require("react-dom");
      if (typeof ReactDOM?.createPortal === "function") createPortal = ReactDOM.createPortal;
    } catch { /* 无 react-dom 种子词：内联回退 */ }

    const STATUS = "/qwen-token-plan-full/status";
    const REFRESH = "/qwen-token-plan-full/refresh";
    const LOGIN = "/qwen-token-plan-full/login";
    const LOGIN_CANCEL = "/qwen-token-plan-full/login/cancel";
    const LOGOUT = "/qwen-token-plan-full/logout";
    const CREDENTIALS = "/qwen-token-plan-full/credentials";
    const PACKAGE_NAME = "dsh-qwen-token-plan-full";
    const STYLE_ID = "dsh-qwen-token-plan-full.css";
    const POLL_MS = 30_000;
    const MASK_DOTS = "••••••••••••";

    function catalogFooter(info, english, timestamps) {
      const labels = english
        ? { idle: "Idle", queued: "Queued", probing: "Probing", completed: "Complete", failed: "Failed" }
        : { idle: "空闲", queued: "已排队", probing: "探测中", completed: "已完成", failed: "同步失败" };
      const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
      if (typeof info?.state !== "string" || !Object.hasOwn(labels, info.state)) return null;
      const state = info.state;
      const done = count(info?.progress?.completed);
      const total = count(info?.progress?.total);
      const requests = count(info?.probeRequests);
      const summary = (english ? "Models · " : "模型目录 · ") + labels[state]
        + (total ? ` · ${done}/${total}` : "")
        + (english ? ` · ${requests} probe requests` : ` · 探测 ${requests} 次`);
      const download = () => {
        // 只导出固定枚举、计数和时间，不复制接口响应或错误文本。
        const report = { plugin: "dsh-qwen-token-plan-full", state, done, total, requests,
          syncTimes: Object.fromEntries(Object.entries(timestamps).map(([key, value]) => [key, count(value) || null])) };
        const link = document.createElement("a");
        link.href = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }));
        link.download = report.plugin + "-diagnostics.json";
        try { link.click(); } finally { setTimeout(() => URL.revokeObjectURL(link.href), 1000); }
      };
      return React.createElement("div", { className: "qtpf-foot", style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" } },
        React.createElement("span", { role: "status" }, summary),
        React.createElement("button", { type: "button", className: "qtpf-btn", onClick: download },
          english ? "Export diagnostics" : "导出脱敏诊断"));
    }

    const COPY = {
      zh: {
        badge: "权益", error: "权益 ?",
        planPanelTitle: "套餐剩余", budgetPanelTitle: "Token Plan 权益",
        tier: "套餐等级", tierSource: { gateway: "控制台同步", config: "配置指定", builtin: "内置兜底" },
        credits: "Credits",
        planRemaining: "套餐剩余", planUnknown: "套餐 ?", resetAt: "周期重置", remainingDays: "剩余天数",
        planCreditsLeft: "剩余 Credits", planUsed: "本周期已用", planQuota: "套餐配额",
        entitlements: "套餐权益", entitlementsNote: "Lite / Essential 套餐不含下列权益，升级 Standard 及以上解锁。",
        pausedEquity: "部分权益额度耗尽，对应工具已停用",
        resumeAt: "预计恢复",
        probing: "模型规格探测中…", probeIncomplete: "部分模型规格为保守推断值（上次探测被打断），再点一次面板可重探",
        updatedAt: "面板读取", planAt: "套餐同步", equityAt: "权益同步", serviceAt: "服务额度同步",
        refreshFailed: "更新失败，请重新打开面板重试", refreshParts: { plan: "套餐", equities: "权益", serviceQuotas: "服务免费额度", models: "模型目录" }, noTier: "等级信息未获取（点徽标重试）",
        budgetOff: "权益预算已关闭（config.harnessBudget=false），内置工具不限次。",
        authNeeded: "尚未授权额度查询（支持阿里云 OAuth 一键授权或插件页 AK/SK，无需 Cookie）。",
        authModeAksk: "当前通过阿里云 AK/SK 免浏览器直连查询额度。",
        authModeOAuth: "当前通过阿里云 OAuth 2.0 自动续期同步额度。",
        loginCta: "授权登录", loginCtaAgain: "重新授权", logoutCta: "退出授权", logging: "等待浏览器完成阿里云授权…",
        loginOpenUrl: "打开授权页", loginCancel: "取消", loginFail: "授权未完成",
        loginIdle: "通过系统默认浏览器完成阿里云 OAuth 授权（无需 Chrome 扩展与 Cookie），授权后长期自动续期。",
        srcCredits: "Credits",
        // 两层额度：官方先扣「服务自带免费额度」，再扣「Token Plan 附赠权益」。
        srcService: "服务额度", srcPlan: "套餐权益", srcPaid: "按量付费",
        serviceQuotaTitle: "服务自带免费额度", planQuotaTitle: "Token Plan 附赠权益",
        chargeNow: "当前扣减", chargeServiceHint: "官方先扣服务自带免费额度，用完才动套餐权益——此时套餐权益满格是正常的。",
        chargePlanHint: "服务自带额度已用完，现在扣的是套餐附赠权益。",
        chargePaidHint: "两层免费额度都已用完，超出部分按目录价 88 折走按量账单（真花钱）。",
        serviceExpires: "服务额度到期", serviceQuotaStale: "服务自带额度暂不可用（点徽标重试）；下方套餐权益仍可用。",
        mcpChannel: "权益通道", mcpMounted: "已连通",
        mcpMissingKey: "未配置百炼按量付费 Key，权益额度用不上：现在每次调用都在花 Credits。请到百炼控制台创建 sk- 开头的 Key 并存为",
        mcpNoManager: "宿主未提供 MCP 服务，权益通道不可用（仍走 Credits）。",
        mcpExhausted: "权益额度已用尽，对应能力自动回落模型 API（开始花 Credits）。",
        cfgTitle: "API Key 配置",
        cfgLock: "保存后安全隔离",
        cfgSubtitle: "输入或粘贴 Key 后点击保存，密钥将隔离存入 DSH 凭据库并立即生效，保存后不再以明文展示。",
        cfgLoading: "正在读取凭据状态…",
        cfgLoadFail: "读取凭据状态失败",
        cfgRetry: "重试",
        cfgRequired: "必填",
        cfgOptional: "可选",
        cfgConfigured: "已配置",
        cfgNotConfigured: "未配置",
        cfgSrcFile: "DSH 凭据库",
        cfgSrcEnv: "环境变量",
        cfgSrcDotenv: ".env 文件",
        cfgSrcOther: "外部凭据",
        cfgReplace: "更换 Key",
        cfgClear: "清除",
        cfgClearConfirm: "确认清除",
        cfgSave: "保存",
        cfgSaving: "保存中…",
        cfgCancel: "取消",
        cfgSaved: "已安全保存至 DSH 凭据库，立即生效",
        cfgCleared: "已清除已保存的 API Key",
        cfgReadOnly: "当前 DSH 凭据存储为只读模式，无法在页面写入。",
        cfgEnvOverrideHint: "当前由环境变量提供；在此保存的新 Key 将优先覆盖生效。",
        cfgMaskLabel: "已隐藏的 API Key",
        cfgErrEmpty: "请输入 API Key",
        cfgErrTooLong: "API Key 长度超出允许范围",
        cfgErrQuotes: "请只粘贴 API Key 本身，不要包含引号",
        cfgErrBearer: "请只粘贴 API Key 本身，不要包含 Bearer 前缀",
        cfgErrEnvLine: "请只填写 API Key 值，不要包含变量名和等号",
        cfgErrChars: "API Key 仅允许可见 ASCII 字符，不能包含空格、换行或中文",
        cfgKinds: {
          "token-plan": {
            label: "千问 Token Plan API Key",
            desc: "用于模型对话、国内 / 国际站自动识别与额度同步（通常以 sk-sp- 开头）",
            placeholder: "输入或粘贴 Token Plan API Key",
          },
          "bailian-mcp": {
            label: "百炼按量付费 Key（MCP 权益通道）",
            desc: "启用 7 项百炼 MCP 免费权益通道，优先消耗免费权益而非 Credits（sk- / sk-ws- 开头）",
            placeholder: "输入或粘贴百炼按量付费 Key",
          },
          "aliyun-ak": {
            label: "阿里云 AccessKey ID（额度直连）",
            desc: "可选：与 AccessKey Secret 配对即可零浏览器直连百炼 CLI 网关查额度（未配也可点面板「授权登录」走阿里云 OAuth）",
            placeholder: "输入或粘贴 AccessKey ID（LTAI…）",
          },
          "aliyun-sk": {
            label: "阿里云 AccessKey Secret（额度直连）",
            desc: "可选：与 AccessKey ID 配对，隔离保存至 DSH 凭据库，支持只读最小权限 RAM 子账号",
            placeholder: "输入或粘贴 AccessKey Secret",
          },
        },
      },
      en: {
        badge: "Tools", error: "Tools ?",
        planPanelTitle: "Plan remaining", budgetPanelTitle: "Token Plan benefits",
        tier: "Plan tier", tierSource: { gateway: "console sync", config: "configured", builtin: "builtin fallback" },
        credits: "credits",
        planRemaining: "Plan remaining", planUnknown: "Plan ?", resetAt: "Period resets", remainingDays: "Days left",
        planCreditsLeft: "Credits left", planUsed: "Used this period", planQuota: "Plan quota",
        entitlements: "Plan benefits", entitlementsNote: "Lite / Essential plans include none of these; upgrade to Standard or Pro.",
        pausedEquity: "Some benefit quotas exhausted; matching tools disabled",
        resumeAt: "Resumes",
        probing: "Probing model specs…", probeIncomplete: "Some model specs are conservative estimates (last probe was interrupted); reopen the panel to re-probe",
        updatedAt: "Panel read", planAt: "Plan synced", equityAt: "Benefits synced", serviceAt: "Service synced",
        refreshFailed: "Update failed. Reopen the panel to retry.", refreshParts: { plan: "Plan", equities: "Benefits", serviceQuotas: "Service free quota", models: "Models" }, noTier: "Tier info unavailable (click the badge to retry)",
        budgetOff: "Budget disabled (config.harnessBudget=false); built-in tools unlimited.",
        authNeeded: "Quota sync not authorized yet (sign in with Aliyun OAuth or configure AK/SK — no cookies needed).",
        authModeAksk: "Syncing quota directly via Alibaba Cloud AK/SK (no browser needed).",
        authModeOAuth: "Syncing quota via Aliyun OAuth 2.0 with automatic renewal.",
        loginCta: "Sign in (OAuth)", loginCtaAgain: "Re-authorize", logoutCta: "Sign out", logging: "Waiting for Aliyun OAuth in browser…",
        loginOpenUrl: "Open auth page", loginCancel: "Cancel", loginFail: "Authorization failed",
        loginIdle: "Authorizes via Aliyun official OAuth in your default browser (no Chrome extension or cookies required); renews automatically.",
        srcCredits: "credits",
        srcService: "service quota", srcPlan: "plan benefit", srcPaid: "pay-as-you-go",
        serviceQuotaTitle: "Service free quota", planQuotaTitle: "Token Plan benefit",
        chargeNow: "Charging", chargeServiceHint: "The service's own free quota is deducted first; plan benefits only start once it runs out, so a full plan balance is expected.",
        chargePlanHint: "Service free quota is used up; plan benefits are now being deducted.",
        chargePaidHint: "Both free layers are exhausted; overage is billed pay-as-you-go at 12% off list price (real money).",
        serviceExpires: "Service quota expires", serviceQuotaStale: "Service free quota unavailable (refresh to retry); plan benefits below still apply.",
        mcpChannel: "Benefit channel", mcpMounted: "connected",
        mcpMissingKey: "No Bailian pay-as-you-go key configured, so benefit quotas go unused and every call burns credits. Create an sk- key in the Bailian console and store it as",
        mcpNoManager: "Host has no MCP service; the benefit channel is unavailable (still credits).",
        mcpExhausted: "Benefit quota exhausted; matching tools fell back to the model API (now spending credits).",
        cfgTitle: "API Key Settings",
        cfgLock: "Isolated after save",
        cfgSubtitle: "Type or paste your key and click Save. It is stored isolated in DSH Credentials, takes effect immediately, and is never shown in plaintext again.",
        cfgLoading: "Loading credential status…",
        cfgLoadFail: "Failed to load credential status",
        cfgRetry: "Retry",
        cfgRequired: "Required",
        cfgOptional: "Optional",
        cfgConfigured: "Configured",
        cfgNotConfigured: "Not set",
        cfgSrcFile: "DSH Credentials",
        cfgSrcEnv: "Env var",
        cfgSrcDotenv: ".env file",
        cfgSrcOther: "External",
        cfgReplace: "Replace",
        cfgClear: "Clear",
        cfgClearConfirm: "Confirm clear",
        cfgSave: "Save",
        cfgSaving: "Saving…",
        cfgCancel: "Cancel",
        cfgSaved: "Saved securely to DSH Credentials (active immediately)",
        cfgCleared: "Saved API key cleared",
        cfgReadOnly: "DSH credential storage is read-only and cannot be modified here.",
        cfgEnvOverrideHint: "Currently provided via environment; saving a new key here overrides it.",
        cfgMaskLabel: "Hidden API key",
        cfgErrEmpty: "Please enter an API key",
        cfgErrTooLong: "API key is too long",
        cfgErrQuotes: "Paste only the API key without surrounding quotes",
        cfgErrBearer: "Paste only the API key without the Bearer prefix",
        cfgErrEnvLine: "Paste only the API key value, not NAME=VALUE",
        cfgErrChars: "API key must contain printable ASCII characters only (no spaces or line breaks)",
        cfgKinds: {
          "token-plan": {
            label: "Qwen Token Plan API Key",
            desc: "Used for model requests, CN/Intl endpoint detection, and quota sync (usually starts with sk-sp-)",
            placeholder: "Type or paste Token Plan API key",
          },
          "bailian-mcp": {
            label: "Bailian Pay-as-you-go Key (MCP Benefits)",
            desc: "Unlocks 7 Bailian MCP free benefit channels so free quotas are used before Credits (sk- / sk-ws-)",
            placeholder: "Type or paste Bailian pay-as-you-go key",
          },
          "aliyun-ak": {
            label: "Alibaba Cloud AccessKey ID (Headless Quota)",
            desc: "Optional: pair with AccessKey Secret for browserless Bailian CLI gateway quota sync (or use panel OAuth sign-in)",
            placeholder: "Type or paste AccessKey ID (LTAI…)",
          },
          "aliyun-sk": {
            label: "Alibaba Cloud AccessKey Secret (Headless Quota)",
            desc: "Optional: stored isolated in DSH Credentials; least-privilege read-only RAM user supported",
            placeholder: "Type or paste AccessKey Secret",
          },
        },
      },
    };

    /**
     * Token Plan 服务端权益清单（2026-11-03 抓自 platform.qianwenai.com/pricing/token-plan
     * 「Harness 权益」对照表；lite/essential 均不含，故只列 standard/pro 配额）。
     * equity = 宿主 equityCounts 的键：剩余额度 = 官方周期配额 − 本周期返回/调用次数
     * （宿主按 *_call 事件与媒体工具结果计数），耗尽即停用。行值显示「剩余/周期总额」。
     * 计数不可用（网关兜底且无本地计数）时回退静态配额文案。
     */
    const ENTITLEMENTS = Object.freeze([
      { zh: "联网搜索增强", en: "Web search (enhanced)", equity: "search_pro", q: { zh: { standard: "100 次/月", pro: "500 次/月" }, en: { standard: "100 calls/mo", pro: "500 calls/mo" } } },
      { zh: "垂类搜索", en: "Vertical search", equity: "vertical_search", q: { zh: { standard: "100 次/月", pro: "500 次/月" }, en: { standard: "100 calls/mo", pro: "500 calls/mo" } } },
      { zh: "网页解析", en: "Web page parsing", equity: "webfetch", q: { zh: { standard: "1000 次/月", pro: "5000 次/月" }, en: { standard: "1000 calls/mo", pro: "5000 calls/mo" } } },
      { zh: "代码解释器", en: "Code interpreter", equity: "code_interpreter", q: { zh: { standard: "100 次/月", pro: "500 次/月" }, en: { standard: "100 calls/mo", pro: "500 calls/mo" } } },
      { zh: "语音合成", en: "Speech synthesis", equity: "tts", q: { zh: { standard: "1 万字符/月", pro: "1 万字符/月" }, en: { standard: "10k chars/mo", pro: "10k chars/mo" } } },
      { zh: "语音识别", en: "Speech recognition", equity: "asr", q: { zh: { standard: "5 小时/月", pro: "5 小时/月" }, en: { standard: "5 hours/mo", pro: "5 hours/mo" } } },
      { zh: "图像生成", en: "Image generation", equity: "image_generation", q: { zh: { standard: "20 张/月", pro: "50 张/月" }, en: { standard: "20 images/mo", pro: "50 images/mo" } } },
      // 视频在 Token Plan 侧没有独立权益实例（第二层无它），但服务自带额度里有 10 秒试用，
      // 所以 equity=null 而 serviceKey 有值：第一层显示真实余量，第二层仍显示「✓ 包含」。
      { zh: "视频生成", en: "Video generation", equity: null, serviceKey: "video_generation", q: { zh: { standard: "✓ 包含", pro: "✓ 包含" }, en: { standard: "✓ included", pro: "✓ included" } } },
    ]);

    /**
     * 行值「剩余/总量」：第二层取 equityCounts（官方余额−调用次数），第一层取 serviceQuotas。
     * 两层同格式，用户才能直接对比。秒按小时显示；大数按万缩写。
     * 注意第一层的 unit 一律用宿主归一后的值（字符/秒），不用上游 ShowUnit——
     * 上游语音合成的 Init 是「万字」、Curr 是「word」，直接显示会两边口径不一致。
     */
    function quotaValue(count, en) {
      if (!count || !Number.isFinite(count.quota) || count.quota <= 0) return null;
      const fmt = (n) => (n >= 10000
        ? (en ? `${Math.round(n / 100) / 10}k` : `${Math.round(n / 1000) / 10}万`)
        : String(n));
      if (count.unit === "秒") {
        // 秒级小额度（如视频自带 10 秒试用）按小时会被四舍五入成「0h/0h」，
        // 看着像没有额度。不足 1 分钟就直接报秒，别把真实余量抹成 0。
        if (count.quota < 60) return `${count.remaining}/${count.quota}${en ? "s" : "秒"}`;
        const h = (n) => `${Math.round(n / 360) / 10}h`;
        return `${h(count.remaining)}/${h(count.quota)}`;
      }
      const unit = en ? (count.unit === "次" ? "" : ` ${count.unit === "张" ? "img" : count.unit === "字符" ? "chr" : count.unit}`) : count.unit;
      return `${fmt(count.remaining)}/${fmt(count.quota)}${unit}`;
    }

    /**
     * 「当前扣减」标签：宿主 chargeSources 已把「通道」与「扣减层」合成结论。
     * service = 正在扣服务自带免费额度；equity = 正在扣套餐权益；
     * paid = 两层用尽走按量账单；credits = 走模型 API；unknown = 数据不足，不猜。
     */
    function chargeTag(source, copy) {
      switch (source) {
        case "service": return { kind: "service", text: copy.srcService };
        case "equity": return { kind: "equity", text: copy.srcPlan };
        case "paid": return { kind: "paid", text: copy.srcPaid };
        case "credits": return { kind: "credits", text: copy.srcCredits };
        default: return null;
      }
    }

    /** 整块的主扣减层提示：取七项里「最靠前还在扣的层」，一句话讲清钱从哪出。 */
    function chargeSummary(status, copy) {
      const sources = Object.values(status?.chargeSources ?? {});
      if (sources.includes("service")) return copy.chargeServiceHint;
      if (sources.includes("equity")) return copy.chargePlanHint;
      if (sources.includes("paid")) return copy.chargePaidHint;
      return null;
    }

    function pickLocale() {
      const lang = (typeof document !== "undefined" && document.documentElement?.lang) || (typeof navigator !== "undefined" && navigator.language) || "";
      return String(lang).toLowerCase().startsWith("zh") ? COPY.zh : COPY.en;
    }

    // POST refresh 是「回源重拉」：服务端要等站点判定 + 目录刷新 + 可能的能力重探，
    // 跨境慢网下能到十几秒。没有超时的话 fetch 会一直挂着，面板既不更新也不报错，
    // 用户只看到「点了没反应」。这里给它一个明确的上限，超时就退回旧状态并提示。
    const REFRESH_TIMEOUT_MS = 45_000;
    const REQUEST_TIMEOUT_MS = 30_000;

    function buildFetchSignal(timeoutMs, externalSignal) {
      const signals = [];
      if (externalSignal) signals.push(externalSignal);
      if (timeoutMs > 0 && typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
        signals.push(AbortSignal.timeout(timeoutMs));
      }
      if (signals.length === 0) return undefined;
      if (signals.length === 1) return signals[0];
      if (typeof AbortSignal.any === "function") return AbortSignal.any(signals);
      return signals[0];
    }

    async function request(path, method, externalSignal) {
      const timeoutMs = method === "POST" && path === REFRESH ? REFRESH_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
      const signal = buildFetchSignal(timeoutMs, externalSignal);
      const response = await fetch(path, {
        method: method ?? "GET",
        credentials: "same-origin",
        headers: { accept: "application/json" },
        cache: "no-store",
        ...(signal ? { signal } : {}),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok || payload === null) {
        throw new Error(typeof payload?.error === "string" ? payload.error : `HTTP ${response.status}`);
      }
      return payload;
    }

    async function requestCredentials(method, body, queryRef) {
      const url = queryRef ? `${CREDENTIALS}?ref=${encodeURIComponent(queryRef)}` : CREDENTIALS;
      const headers = { accept: "application/json" };
      const init = { method, credentials: "same-origin", cache: "no-store", headers };
      if (body !== undefined) {
        headers["content-type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
        init.signal = AbortSignal.timeout(15_000);
      }
      const response = await fetch(url, init);
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload || payload.ok === false) {
        throw new Error(typeof payload?.error === "string" ? payload.error : `HTTP ${response.status}`);
      }
      return payload;
    }

    function validateKeyDraft(raw, copy) {
      const value = typeof raw === "string" ? raw.trim() : "";
      if (!value) return copy.cfgErrEmpty;
      if (value.length > 512) return copy.cfgErrTooLong;
      if (
        (value.startsWith("\"") && value.endsWith("\""))
        || (value.startsWith("'") && value.endsWith("'"))
        || (value.startsWith("`") && value.endsWith("`"))
      ) return copy.cfgErrQuotes;
      if (/^bearer\s+/i.test(value)) return copy.cfgErrBearer;
      if (/^[A-Za-z_][A-Za-z0-9_]*=(?!=*$)/.test(value)) return copy.cfgErrEnvLine;
      if (!/^[\x21-\x7E]+$/.test(value)) return copy.cfgErrChars;
      return null;
    }

    function fmtTime(ms, locale) {
      if (!ms || !Number.isFinite(new Date(ms).getTime())) return "—";
      try { return new Date(ms).toLocaleString(locale === COPY.en ? "en-US" : "zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }); }
      catch { return String(ms); }
    }

    const cssText = () => `
.qtpf-badge{display:inline-flex;align-items:center;gap:4px;height:22px;padding:0 8px;border-radius:11px;
  border:1px solid var(--dsw-alias-border-l2,rgba(120,120,140,.28));
  background:var(--dsw-alias-interactive-bg-hover,rgba(120,120,140,.08));cursor:pointer;user-select:none;
  font-family:inherit;font-size:11px;font-weight:500;line-height:1;
  font-variant-numeric:lining-nums tabular-nums;
  color:var(--dsw-alias-label-secondary,inherit);white-space:nowrap;transition:background .15s,border-color .15s,color .15s}
.qtpf-badge:hover,.qtpf-badge[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-active,rgba(120,120,140,.18));color:var(--dsw-alias-label-primary,inherit)}
.qtpf-badge.paused{border-color:var(--dsw-alias-state-warn-primary,rgba(234,140,32,.65));
  background:var(--dsw-alias-state-warn-tertiary,rgba(234,140,32,.14));
  color:var(--dsw-alias-state-warn-label,#b45309)}
.qtpf-badge.plan{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary,#2ea06e) 48%,transparent);
  background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#2ea06e) 11%,transparent);
  color:var(--dsw-alias-label-primary,inherit)}
.qtpf-badge.plan:hover,.qtpf-badge.plan[aria-expanded="true"]{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#2ea06e) 20%,transparent)}
.qtpf-badge+.qtpf-badge{margin-left:6px}
.qtpf-backdrop{position:fixed;inset:0;z-index:2147483000;background:transparent}
.qtpf-panel{position:fixed;z-index:2147483001;right:24px;bottom:64px;width:320px;max-width:calc(100vw - 24px);max-height:70vh;overflow:auto;
  box-sizing:border-box;
  border-radius:var(--dsw-radius-lg,12px);
  border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l1,rgba(120,120,140,.24)));
  background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-2,var(--dsw-specific-menu,#fff)));
  backdrop-filter:var(--dsw-menu-backdrop-filter,none);
  color:var(--dsw-alias-label-primary,#1c1c28);
  box-shadow:var(--dsw-elevation-prominent,0 8px 28px rgba(0,0,0,.14));padding:12px 14px;
  font-family:inherit;font-size:13px;line-height:1.55;
  font-variant-numeric:lining-nums tabular-nums}
.qtpf-title{display:flex;align-items:center;justify-content:space-between;font-weight:650;font-size:14px;margin-bottom:10px;
  color:var(--dsw-alias-label-primary,inherit)}
.qtpf-row{display:flex;justify-content:space-between;gap:12px;padding:3px 0}
.qtpf-row .k{color:var(--dsw-alias-label-secondary,#6a6a7a);flex:none}
.qtpf-row .v{font-weight:550;text-align:right;color:var(--dsw-alias-label-primary,inherit)}
.qtpf-row.exhausted{opacity:.55}
.qtpf-row.exhausted .v{color:var(--dsw-alias-state-warn-label,#b45309);font-weight:600}
.qtpf-src{font-style:normal;font-weight:500;font-size:10px;margin-left:6px;padding:1px 5px;border-radius:6px;
  border:1px solid transparent;white-space:nowrap}
.qtpf-src.equity{color:var(--dsw-alias-state-success-primary,#1f7a52);background:color-mix(in srgb,currentColor 14%,transparent);border-color:color-mix(in srgb,currentColor 35%,transparent)}
.qtpf-src.credits{color:var(--dsw-alias-state-warn-label,#8a6a1f);background:color-mix(in srgb,currentColor 14%,transparent);border-color:color-mix(in srgb,currentColor 35%,transparent)}
.qtpf-src.service{color:var(--dsw-alias-state-business-primary,#1f5f8a);background:color-mix(in srgb,currentColor 14%,transparent);border-color:color-mix(in srgb,currentColor 35%,transparent)}
.qtpf-src.paid{color:var(--dsw-alias-state-error-primary,#a33a2a);background:color-mix(in srgb,currentColor 14%,transparent);border-color:color-mix(in srgb,currentColor 35%,transparent)}
.qtpf-src.unknown{color:var(--dsw-alias-label-tertiary,#6a6a7a);background:color-mix(in srgb,currentColor 12%,transparent);border-color:color-mix(in srgb,currentColor 30%,transparent)}
.qtpf-layer{margin:6px 0 2px;font-size:11px;font-weight:650;color:var(--dsw-alias-label-secondary,inherit);display:flex;justify-content:space-between;gap:8px}
.qtpf-layer .hint{font-weight:400;color:var(--dsw-alias-label-tertiary,inherit);text-align:right}
.qtpf-sec{margin:10px 0 4px;font-size:11px;font-weight:650;letter-spacing:.06em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,inherit)}
.qtpf-warn{margin:8px 0;padding:8px 10px;border-radius:var(--dsw-radius-sm,8px);
  background:var(--dsw-alias-state-warn-tertiary,rgba(234,140,32,.12));
  color:var(--dsw-alias-state-warn-label,#b45309);font-size:12px}
.qtpf-login{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;margin-top:10px}
.qtpf-login .msg{flex:1;min-width:140px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,inherit);white-space:pre-line}
.qtpf-btn{height:26px;padding:0 12px;border-radius:var(--dsw-radius-sm,8px);
  border:1px solid color-mix(in srgb,var(--dsw-alias-state-success-primary,#2ea06e) 55%,transparent);
  background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#2ea06e) 14%,transparent);
  color:var(--dsw-alias-label-primary,inherit);cursor:pointer;font-family:inherit;font-size:12px;font-weight:600;line-height:1;white-space:nowrap}
.qtpf-panel a.qtpf-btn,.qtpf-panel a.qtpf-btn:visited{color:var(--dsw-alias-label-primary,inherit);text-decoration:none}
.qtpf-btn:hover{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#2ea06e) 26%,transparent)}
.qtpf-btn.ghost{border-color:var(--dsw-alias-border-l2,rgba(120,120,140,.4));
  background:var(--dsw-alias-interactive-bg-hover,rgba(120,120,140,.1))}
.qtpf-btn.ghost:hover{background:var(--dsw-alias-interactive-bg-active,rgba(120,120,140,.2))}
.qtpf-big{display:flex;align-items:baseline;gap:8px;margin:2px 0 4px}
.qtpf-big b{font-size:32px;font-weight:720;letter-spacing:-.02em;line-height:1.1;color:var(--dsw-alias-label-primary,inherit)}
.qtpf-big span{font-size:12px;color:var(--dsw-alias-label-tertiary,inherit)}
.qtpf-bar{height:6px;border-radius:3px;background:var(--dsw-alias-border-l3,rgba(120,120,140,.2));overflow:hidden;margin:4px 0 2px}
.qtpf-bar.plan>i{display:block;height:100%;border-radius:3px;background:var(--dsw-alias-state-success-primary,linear-gradient(90deg,#34c98a,#2aa06e))}
.qtpf-foot{margin-top:8px;font-size:11px;color:var(--dsw-alias-label-tertiary,inherit);text-align:right}
body[data-ds-dark-theme] .qtpf-panel{background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-2,var(--dsw-specific-menu,#26262f)));
  color:var(--dsw-alias-label-primary,#e8e8f0);
  border-color:var(--dsw-alias-border-l2,rgba(160,160,180,.22));
  box-shadow:var(--dsw-elevation-prominent,0 8px 28px rgba(0,0,0,.45))}
body[data-ds-dark-theme] .qtpf-badge.paused,body[data-ds-dark-theme] .qtpf-warn,body[data-ds-dark-theme] .qtpf-row.exhausted .v{
  color:var(--dsw-alias-state-warn-label,#f0b35a)}
body[data-ds-dark-theme] .qtpf-src.equity{color:var(--dsw-alias-state-success-primary,#6fe0aa);background:color-mix(in srgb,currentColor 18%,transparent)}
body[data-ds-dark-theme] .qtpf-src.credits{color:var(--dsw-alias-state-warn-label,#e8c96a);background:color-mix(in srgb,currentColor 18%,transparent)}
body[data-ds-dark-theme] .qtpf-src.service{color:var(--dsw-alias-state-business-primary,#7cc4f0);background:color-mix(in srgb,currentColor 18%,transparent)}
body[data-ds-dark-theme] .qtpf-src.paid{color:var(--dsw-alias-state-error-primary,#f0937f);background:color-mix(in srgb,currentColor 18%,transparent)}
body[data-ds-dark-theme] .qtpf-src.unknown{color:var(--dsw-alias-label-tertiary,#a8a8bc);background:color-mix(in srgb,currentColor 16%,transparent)}
.qtpf-cfg{display:flex;flex-direction:column;gap:12px;font-family:inherit;color:var(--dsw-alias-label-primary,inherit)}
.qtpf-cfg-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.qtpf-cfg h4.qtpf-cfg-title{margin:0;font-size:14px;line-height:20px;font-weight:600;color:var(--dsw-alias-label-primary,inherit)}
.qtpf-cfg-lock{display:inline-flex;align-items:center;gap:4px;font-size:11px;line-height:16px;padding:2px 8px;border-radius:999px;
  color:var(--dsw-alias-label-secondary,#5a5a6a);background:var(--dsw-alias-bg-module-platform,rgba(120,120,140,.1));
  border:1px solid var(--dsw-alias-border-l2,rgba(120,120,140,.22))}
.qtpf-cfg-sub{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#6a6a7a)}
.qtpf-cfg-list{display:flex;flex-direction:column;gap:10px}
.qtpf-cfg-card{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border-radius:var(--dsw-radius-md,10px);
  border:1px solid var(--dsw-alias-border-l2,rgba(120,120,140,.22));
  background:var(--dsw-alias-bg-layer-1,rgba(120,120,140,.03))}
.qtpf-cfg-card-top{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.qtpf-cfg-name-wrap{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.qtpf-cfg-name{font-size:13px;line-height:20px;font-weight:600;color:var(--dsw-alias-label-primary,inherit)}
.qtpf-cfg-tag{font-size:11px;line-height:16px;padding:1px 6px;border-radius:6px;font-weight:500;
  background:var(--dsw-alias-bg-module-platform,rgba(120,120,140,.12));color:var(--dsw-alias-label-secondary,#6a6a7a)}
.qtpf-cfg-tag.req{color:var(--dsw-alias-state-business-primary,#2563eb);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 12%,transparent)}
.qtpf-cfg-status{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#7a7a8a)}
.qtpf-cfg-status.ok{color:var(--dsw-alias-state-success-primary,#1f7a52)}
.qtpf-cfg-dot{width:7px;height:7px;border-radius:50%;background:currentColor;flex:none}
.qtpf-cfg-desc{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#6a6a7a)}
.qtpf-cfg code.qtpf-cfg-code{display:inline-block;margin-left:6px;padding:1px 5px;border-radius:4px;font-size:11px;
  font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);
  background:var(--dsw-alias-bg-module-platform,rgba(120,120,140,.12));color:var(--dsw-alias-label-secondary,inherit)}
.qtpf-cfg-ctrl{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.qtpf-cfg-mask{flex:1;min-width:180px;height:32px;display:flex;align-items:center;padding:0 10px;border-radius:var(--dsw-radius-sm,8px);
  border:1px solid var(--dsw-alias-border-l2,rgba(120,120,140,.24));
  background:var(--dsw-alias-bg-module-platform,rgba(120,120,140,.08));
  font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:13px;letter-spacing:.12em;
  color:var(--dsw-alias-label-secondary,#6a6a7a);user-select:none;-webkit-user-select:none}
.qtpf-cfg-input{flex:1;min-width:200px;height:32px;box-sizing:border-box;padding:0 10px;border-radius:var(--dsw-radius-sm,8px);
  border:1px solid var(--dsw-alias-border-l2,rgba(120,120,140,.32));
  background:var(--dsw-alias-bg-layer-2,transparent);color:var(--dsw-alias-label-primary,inherit);
  font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:13px;line-height:1;outline:none;transition:border-color .15s}
.qtpf-cfg-input:focus{border-color:var(--dsw-alias-state-business-primary,#3b82f6)}
.qtpf-cfg-input[aria-invalid="true"]{border-color:var(--dsw-alias-state-error-primary,#dc2626)}
.qtpf-cfg-btn{height:32px;padding:0 12px;border-radius:var(--dsw-radius-sm,8px);cursor:pointer;white-space:nowrap;
  border:1px solid var(--dsw-alias-border-l2,rgba(120,120,140,.32));
  background:var(--dsw-alias-interactive-bg-hover,rgba(120,120,140,.08));
  color:var(--dsw-alias-label-primary,inherit);font-family:inherit;font-size:12px;font-weight:500;line-height:1;transition:background .15s,border-color .15s,opacity .15s}
.qtpf-cfg-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-active,rgba(120,120,140,.16))}
.qtpf-cfg-btn:disabled{opacity:.48;cursor:not-allowed}
.qtpf-cfg-btn.primary{border-color:color-mix(in srgb,var(--dsw-alias-button-primary-fill,var(--dsw-alias-state-business-primary,#2563eb)) 60%,transparent);
  background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-state-business-primary,#2563eb));color:var(--dsw-alias-label-primary-foreground,#fff)}
.qtpf-cfg-btn.primary:hover:not(:disabled){filter:brightness(1.06)}
.qtpf-cfg-btn.danger{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 45%,transparent);
  color:var(--dsw-alias-state-error-primary,#dc2626);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 8%,transparent)}
.qtpf-cfg-btn.danger:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 16%,transparent)}
.qtpf-cfg-msg{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#6a6a7a)}
.qtpf-cfg-msg.err{color:var(--dsw-alias-state-error-primary,#dc2626)}
.qtpf-cfg-msg.ok{color:var(--dsw-alias-state-success-primary,#1f7a52)}
body[data-ds-dark-theme] .qtpf-cfg-card{background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,.03));border-color:var(--dsw-alias-border-l2,rgba(255,255,255,.12))}
body[data-ds-dark-theme] .qtpf-cfg-input{background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.22));border-color:var(--dsw-alias-border-l2,rgba(255,255,255,.16))}
body[data-ds-dark-theme] .qtpf-cfg-status.ok,body[data-ds-dark-theme] .qtpf-cfg-msg.ok{color:var(--dsw-alias-state-success-primary,#5ad69c)}
body[data-ds-dark-theme] .qtpf-cfg-msg.err,body[data-ds-dark-theme] .qtpf-cfg-btn.danger{color:var(--dsw-alias-state-error-primary,#f87171)}
`;

    function Row({ k, v, dim, tag }) {
      return React.createElement("div", { className: `qtpf-row${dim ? " exhausted" : ""}` },
        React.createElement("span", { className: "k" }, k),
        React.createElement("span", { className: "v" }, v,
          // 来源标注：这一项此刻花的是「权益」还是「Credits」。
          // 不标的话用户看着权益满格、Credits 却在掉，根本分不清钱从哪出（2026-11-23）。
          tag ? React.createElement("i", { className: `qtpf-src ${tag.kind}` }, tag.text) : null));
    }

    /** 套餐剩余换算：徽标与套餐面板共用，口径一致。 */
    function planFacts(status) {
      const tier = status?.tier ?? null;
      const pctLeft = tier?.planUsagePercent != null
        ? Math.max(0, Math.min(100, 100 - tier.planUsagePercent))
        : null;
      const creditsLeft = tier?.monthlyCredits && pctLeft != null
        ? Math.round(tier.monthlyCredits * pctLeft / 100)
        : null;
      return { tier, pctLeft, creditsLeft };
    }

    /**
     * 额度授权区（只在套餐面板出现）：完全脱离 dsh-chrome-bridge 与 Cookie。
     * - aksk：已配阿里云 AccessKey，直接展示免浏览器直连状态；
     * - waiting：已启动阿里云官方 OAuth 2.0 PKCE 授权，展示等待文案、授权页链接与取消按钮；
     * - 其他状态：展示「授权登录」/「重新授权」按钮与清晰状态提示。
     */
    function LoginBlock({ status, copy, busy, error, onLogin, onCancelLogin, onLogout }) {
      const rl = status?.auth?.login ?? status?.relogin ?? {};
      const authMode = status?.auth?.mode ?? "none";
      const tier = status?.tier ?? null;
      const en = copy === COPY.en;
      if (rl.state === "waiting") {
        const line = `⏳ ${copy.logging}${rl.startedAt ? (en ? ` (${fmtTime(rl.startedAt, copy)})` : `（${fmtTime(rl.startedAt, copy)}）`) : ""}`;
        return React.createElement("div", { className: "qtpf-login" },
          React.createElement("span", { className: "msg" }, line),
          rl.authorizeUrl
            ? React.createElement("a", {
                className: "qtpf-btn ghost",
                href: rl.authorizeUrl,
                target: "_blank",
                rel: "noreferrer",
                style: { textDecoration: "none", display: "inline-flex", alignItems: "center" },
              }, copy.loginOpenUrl)
            : null,
          React.createElement("button", { type: "button", className: "qtpf-btn ghost", onClick: onCancelLogin }, copy.loginCancel));
      }
      if (authMode === "aksk") {
        const hint = error || null;
        return React.createElement("div", { className: "qtpf-login" },
          React.createElement("span", { className: "msg" }, hint ? `${copy.authModeAksk}\n${hint}` : copy.authModeAksk));
      }
      const tierStale = tier == null || (tier.source !== "gateway" && tier.source !== "unknown" && tier.source !== "cache");
      const hint = error || (rl.state === "failed" ? rl.message : null);
      const baseMsg = tierStale
        ? copy.authNeeded
        : (authMode === "oauth" ? copy.authModeOAuth : copy.loginIdle);
      const sep = en ? ": " : "：";
      const msg = hint ? `${baseMsg}\n${copy.loginFail}${sep}${hint}` : baseMsg;
      return React.createElement("div", { className: "qtpf-login" },
        React.createElement("span", { className: "msg" }, msg),
        React.createElement("button", { type: "button", className: "qtpf-btn", disabled: busy, onClick: onLogin },
          busy ? "…" : (authMode === "oauth" ? copy.loginCtaAgain : `🔑 ${copy.loginCta}`)),
        authMode === "oauth" && typeof onLogout === "function"
          ? React.createElement("button", { type: "button", className: "qtpf-btn ghost", disabled: busy, onClick: onLogout }, copy.logoutCta)
          : null);
    }

    /**
     * 权益通道状态区（只在权益列表下方出现）。
     *
     * 为什么必须有：官方那 20 张只有走百炼 MCP（sk- / sk-ws- Key）才会被扣，
     * Token Plan 的 sk-sp- Key 一律扣 Credits。缺 Key 时权益永远满格，
     * 光看余额根本看不出来「其实在花 Credits」——所以把通道状态直接摊开。
     */
    function McpBlock({ status, copy }) {
      const mcp = status?.mcp;
      if (!mcp) return null;
      // mcp.status() 在宿主无 mcpManager 时返回 enabled:true + reason:"no-manager"，
      // 必须先判 reason === "no-manager"，否则会被后面的 keyPresent===false / enabled 分支吞掉。
      if (mcp.reason === "no-manager") {
        return React.createElement("div", { className: "qtpf-warn" }, copy.mcpNoManager);
      }
      if (mcp.enabled !== true) return null;
      if (mcp.keyPresent === false) {
        return React.createElement("div", { className: "qtpf-warn" },
          `${copy.mcpMissingKey} ${mcp.credentialRef || "BAILIAN_PAYG_API_KEY"}${copy === COPY.en ? "." : "。"}`);
      }
      const servers = mcp.servers ?? [];
      const connected = servers.filter((item) => item.mounted && (item.state == null || item.state === "connected"));
      const exhausted = servers.some((item) => !item.mounted && item.reason && String(item.reason).includes("耗尽"));
      const rows = [
        React.createElement(Row, { key: "ch", k: copy.mcpChannel, v: `${connected.length}/${servers.length} ${copy.mcpMounted}` }),
      ];
      if (exhausted) rows.push(React.createElement("div", { className: "qtpf-warn", key: "ex" }, copy.mcpExhausted));
      return React.createElement(React.Fragment, null, ...rows);
    }

    /**
     * 两层额度并列（2026-11-23 用户要求）。官方抵扣顺序是
     * 「服务自带免费额度 → Token Plan 附赠权益 → 88 折后付费」，
     * 只报第二层会让用户看着「20/20 满格」以为调用没走通——实际钱扣在第一层。
     *
     * 为什么不做成一张表两列：面板窄，且两层的周期不同（第一层是账号级试用、
     * 有独立到期日；第二层跟订阅周期走），并排会让「到期」归属含糊。分成两小节，
     * 每节标题右挂自己的周期终点，每行右侧标「当前扣减」。
     *
     * 返回节点数组，由调用处 spread 进 Fragment。
     */
    function QuotaLayers({ status, copy, tier, serviceError }) {
      const en = copy === COPY.en;
      const serviceRows = Array.isArray(status?.serviceQuotas) ? status.serviceQuotas : [];
      const equityRows = Array.isArray(status?.equityCounts) ? status.equityCounts : [];
      const byKey = (rows) => new Map(rows.map((row) => [row.key, row]));
      const service = byKey(serviceRows);
      const equity = byKey(equityRows);
      const sources = status?.chargeSources ?? {};
      const nodes = [];

      // ── 第一层：服务自带免费额度 ──
      // **这一层不会刷新**：DescribeFqInstance 的 CurrentCycleStartTime/EndTime 与
      // StartTime/EndTime 完全相同（实测八项皆然），即整个生命周期就是一个周期，
      // 到期或用尽都不再补发。所以用尽的行**直接不画**——留个「0/100」只会让人以为还会回满。
      const serviceVisible = ENTITLEMENTS
        .map((item, idx) => ({ item, idx, key: item.serviceKey || item.equity }))
        .filter(({ key }) => key && Number(service.get(key)?.remaining) > 0);
      const serviceEnabled = status?.serviceQuotasEnabled !== false;
      // 优先读宿主下发的 serviceQuotasFresh（抗时钟回拨/过期）；旧宿主缺该字段时退回 serviceQuotasFetchedAt。
      const serviceFetched = typeof status?.serviceQuotasFresh === "boolean"
        ? status.serviceQuotasFresh
        : Number(status?.serviceQuotasFetchedAt) > 0;
      // 没有任何可用行时不画空表。要分清「已关闭」「取数失败/快照已过期」与「额度真的用完了/无试用项」：
      // 仅在启用且尚未成功拉取或快照已过期时给可操作提示；已关闭或快照新鲜且无余量时整节隐去。
      if (!serviceEnabled) {
        // config.serviceQuotas === false：隐藏第一层
      } else if (serviceRows.length === 0 && !serviceFetched && !serviceError) {
        nodes.push(React.createElement("div", { className: "qtpf-layer", key: "svc-h" },
          React.createElement("span", null, copy.serviceQuotaTitle)));
        nodes.push(React.createElement("div", { className: "qtpf-warn", key: "svc-x" }, copy.serviceQuotaStale));
      } else if (serviceVisible.length > 0) {
        const earliestExpiry = serviceVisible
          .map(({ key }) => Number(service.get(key)?.expiresAt) || 0)
          .filter((ms) => ms > 0)
          .sort((a, b) => a - b)[0];
        nodes.push(React.createElement("div", { className: "qtpf-layer", key: "svc-h" },
          React.createElement("span", null, copy.serviceQuotaTitle),
          earliestExpiry
            ? React.createElement("span", { className: "hint" }, `${copy.serviceExpires} ${fmtTime(earliestExpiry, copy)}`)
            : null));
        serviceVisible.forEach(({ item, idx, key }) => {
          const row = service.get(key);
          const live = quotaValue(row, en);
          // 上游没这一项（例如账号没开通该服务）就不画，别用「—」假装它在。
          if (live == null) return;
          nodes.push(React.createElement(Row, {
            key: `svc-${idx}`,
            k: en ? item.en : item.zh,
            v: live,
            // 标签只标「此刻真在扣的那一层」。两层都挂同一个标签会让第二层看着也在扣，
            // 而它其实纹丝不动——那正是这一版要消除的误解。
            tag: sources[key] === "service" ? chargeTag("service", copy) : null,
          }));
        });
      }

      // ── 第二层：Token Plan 附赠权益 ──
      nodes.push(React.createElement("div", { className: "qtpf-layer", key: "plan-h" },
        React.createElement("span", null, copy.planQuotaTitle),
        tier?.resetTime
          ? React.createElement("span", { className: "hint" }, `${copy.resetAt} ${fmtTime(tier.resetTime, copy)}`)
          : null));
      ENTITLEMENTS.forEach((item, idx) => {
        const row = item.equity ? equity.get(item.equity) : null;
        const live = quotaValue(row, en);
        nodes.push(React.createElement(Row, {
          key: `plan-${idx}`,
          k: en ? item.en : item.zh,
          // 计数不可用时回退静态配额文案（视频恒为「✓ 包含」，它在第二层无独立实例）。
          v: live ?? item.q[en ? "en" : "zh"][tier.specCode],
          dim: Boolean(row && row.remaining <= 0),
          // 视频在第二层没有独立实例，这一行讲的是「包含」而非余额，
          // 扣减层标在第一层那行才有意义（那里有真实的 10 秒试用）。
          // 其余项：只有扣减层真落到第二层（或走模型 API）才标，避免「满格却在扣」的误读。
          tag: item.equity && sources[item.equity] !== "service"
            && !(serviceError && !serviceFetched && sources[item.equity] !== "credits")
            ? chargeTag(sources[item.equity], copy)
            : null,
        }));
      });
      return nodes;
    }

    /** 把刷新失败摘要拆成逐项提示；兼容旧的键数组、新对象和请求级错误。 */
    function describeRefreshFailure(refreshError, copy, serviceDisabled) {
      if (!refreshError) return { show: false, notices: [] };
      const hide = (key) => key === "serviceQuotas" && serviceDisabled;
      const line = (key, detail) => key === "serviceQuotas" && detail === "阿里云拒绝了查询请求，暂时无法获取数据"
        ? (copy === COPY.en ? "Service free quota unavailable. The provider rejected this query." : "服务免费额度暂不可用，阿里云拒绝了本次查询。")
        : [
        copy.refreshParts[key] ?? key,
        copy.refreshFailed,
        typeof detail === "string" ? detail.trim() : "",
      ].filter(Boolean).join(" · ");
      if (Array.isArray(refreshError)) {
        const keys = refreshError.filter((key) => !hide(key));
        return {
          show: refreshError.length === 0 || keys.length > 0,
          notices: keys.map((key) => line(key)),
        };
      }
      if (typeof refreshError === "object") {
        const failed = Array.isArray(refreshError.failed) ? refreshError.failed : [];
        const errors = refreshError.errors && typeof refreshError.errors === "object" ? refreshError.errors : {};
        const keys = failed.filter((key) => !hide(key));
        if (keys.length > 0) return { show: true, notices: keys.map((key) => line(key, errors[key])) };
        const reason = typeof refreshError.error === "string" ? refreshError.error.trim() : "";
        if (reason) return { show: true, notices: [[copy.refreshFailed, reason].filter(Boolean).join(" · ")] };
        return { show: false, notices: [] };
      }
      return typeof refreshError === "string"
        ? { show: true, notices: [[copy.refreshFailed, refreshError].filter(Boolean).join(" · ")] }
        : { show: false, notices: [] };
    }

    /**
     * 面板分两种：mode="plan" 讲套餐剩余（剩余百分比/Credits、等级、周期），
     * mode="budget" 讲套餐权益清单（联网搜索增强/垂类搜索/网页解析/代码解释器/
     * 语音合成/语音识别/图像生成/视频生成，按当前等级显示配额）。徽标与面板一一对应。
     * 交互仿模型切换弹层：无按钮；点徽标打开并强制回源刷新，点面板外（透明遮罩）关闭。
     */
    function Panel({ mode, status, copy, anchor, onClose, login = {}, HostPortal = null, refreshError }) {
      const tier = status?.tier ?? null;
      const usage = status?.usage ?? {};
      const paused = status?.paused ?? {};
      const { pctLeft, creditsLeft } = planFacts(status);
      const isPlan = mode === "plan";
      const title = isPlan ? copy.planPanelTitle : copy.budgetPanelTitle;
      const servicePaused = status?.serviceQuotasEnabled !== false && status?.serviceQuotaRetryAt > Date.now();
      const refreshNotice = describeRefreshFailure(refreshError, copy, isPlan || servicePaused || status?.serviceQuotasEnabled === false);
      const times = isPlan
        ? [[copy.planAt, tier?.source === "gateway" ? tier.fetchedAt : tier?.officialFetchedAt, tier?.source === "gateway"]]
        : [[copy.equityAt, status?.equitiesFetchedAt, status?.equitiesFresh]];
      if (!isPlan && status?.serviceQuotasEnabled !== false) times.push([copy.serviceAt, status?.serviceQuotasFetchedAt, status?.serviceQuotasFresh]);
      times.push([copy.updatedAt, status?.generatedAt]);

      // 锚定在徽标正上方：right/bottom 由 Entry 测量徽标位置得来；高度不越过视口顶部。
      const panelStyle = {
        right: anchor?.right ?? 24,
        bottom: anchor?.bottom ?? 64,
        maxHeight: anchor ? `min(70vh, calc(100vh - ${anchor.bottom + 16}px))` : "70vh",
      };
      const body = React.createElement("div", { className: "qtpf-panel", style: panelStyle, role: "dialog", "aria-label": title },
        React.createElement("div", { className: "qtpf-title" },
          React.createElement("span", null, title),
          React.createElement("span", { style: { fontWeight: 400, opacity: .6, fontSize: 12 } },
            tier ? `${tier.specCode} · ${copy.tierSource[tier.source] ?? tier.source}` : "")),

        !isPlan && servicePaused
          ? React.createElement("div", { className: "qtpf-warn", role: "status" },
              copy === COPY.en
                ? `Service trial quota unavailable. Next attempt after ${fmtTime(status.serviceQuotaRetryAt, copy)}. `
                : `服务试用额度暂不可用，${fmtTime(status.serviceQuotaRetryAt, copy)} 后再次查询。`,
              React.createElement("a", {
                href: "https://billing-cost.console.aliyun.com/home/myfreetier", target: "_blank", rel: "noopener noreferrer",
              }, copy === COPY.en ? "My trials" : "查看我的试用"))
          : null,
        refreshNotice.show
          ? React.createElement("div", { className: "qtpf-warn", role: "status" },
              refreshNotice.notices.length
                ? refreshNotice.notices.map((text, index) => React.createElement("div", { key: `refresh-${index}` }, text))
                : copy.refreshFailed)
          : null,
        status && status.enabled === false
          ? React.createElement("div", { className: "qtpf-warn" }, copy.budgetOff)
          : null,
        paused?.any
          ? React.createElement("div", { className: "qtpf-warn" },
              copy.pausedEquity,
              paused.until ? ` · ${copy.resumeAt} ${fmtTime(paused.until, copy)}` : "")
          : null,

        isPlan
          ? tier
            ? React.createElement(React.Fragment, null,
                React.createElement("div", { className: "qtpf-big" },
                  React.createElement("b", null, pctLeft != null ? `${pctLeft.toFixed(1)}%` : "—"),
                  React.createElement("span", null, copy.planRemaining)),
                React.createElement("div", { className: "qtpf-bar plan" },
                  React.createElement("i", { style: { width: `${pctLeft ?? 0}%` } })),
                React.createElement("div", { className: "qtpf-sec" }, copy.tier),
                React.createElement(Row, { k: copy.planQuota, v: `${tier.monthlyCredits || "—"} ${copy.credits}` }),
                creditsLeft != null
                  ? React.createElement(Row, { k: copy.planCreditsLeft, v: `≈ ${creditsLeft} / ${tier.monthlyCredits} ${copy.credits}` })
                  : null,
                tier.planUsagePercent != null
                  ? React.createElement(Row, { k: copy.planUsed, v: `${tier.planUsagePercent.toFixed(1)}%` })
                  : null,
                tier.remainingDays != null ? React.createElement(Row, { k: copy.remainingDays, v: tier.remainingDays }) : null,
                React.createElement(Row, { k: copy.resetAt, v: fmtTime(tier.resetTime || usage.periodAnchor, copy) + (!tier.resetTime && usage.periodAnchor && usage.periodAnchorSource === "estimated" ? (copy === COPY.en ? " (estimated)" : "（估算）") : "") }),
                tier.fallbackReason ? React.createElement(Row, { k: "fallback", v: String(tier.fallbackReason).slice(0, 60) }) : null,
                React.createElement(LoginBlock, { status, copy, busy: login.busy, error: login.error, onLogin: login.onLogin, onCancelLogin: login.onCancelLogin, onLogout: login.onLogout }))
            : React.createElement(React.Fragment, null,
                React.createElement("div", { className: "qtpf-warn" }, copy.noTier),
                React.createElement(LoginBlock, { status, copy, busy: login.busy, error: login.error, onLogin: login.onLogin, onCancelLogin: login.onCancelLogin, onLogout: login.onLogout }))
          : React.createElement(React.Fragment, null,
              React.createElement("div", { className: "qtpf-sec" }, copy.entitlements),
              tier && (tier.specCode === "standard" || tier.specCode === "pro")
                ? React.createElement(React.Fragment, null,
                    // 一句话讲清「钱此刻从哪一层出」。官方先扣服务自带免费额度，
                    // 不说明的话用户看着套餐权益满格会以为调用没走通（2026-11-23 实测）。
                    (() => {
                      const hint = chargeSummary(status, copy);
                      return hint ? React.createElement("div", { className: "qtpf-layer" },
                        React.createElement("span", null, copy.chargeNow),
                        React.createElement("span", { className: "hint" }, hint)) : null;
                    })(),
                    ...QuotaLayers({ status, copy, tier, serviceError: servicePaused || refreshError?.failed?.includes("serviceQuotas") }),
                    React.createElement(McpBlock, { status, copy }))
                : React.createElement("div", { className: "qtpf-warn" }, copy.entitlementsNote)),

        // 规格探测的状态要露出来。探测是后台跑的付费请求（前台刷新只等 8s 就先回状态），
        // 不显示的话用户看到模型上限不对却无从判断是「还在探」还是「探残了」。
        // probe-incomplete 表示上次探测被打断、规格是保守推断值，再点一次面板即可重探。
        catalogFooter(status?.catalogRefresh, copy === COPY.en, isPlan ? { plan: times[0][1] } : { equity: status?.equitiesFetchedAt, service: status?.serviceQuotasFetchedAt }),
        status?.provider?.probing && !status?.catalogRefresh
          ? React.createElement("div", { className: "qtpf-foot" }, copy.probing)
          : String(status?.provider?.catalogError ?? "").includes("probe-incomplete")
            ? React.createElement("div", { className: "qtpf-warn" }, copy.probeIncomplete)
            : null,

        React.createElement("div", { className: "qtpf-foot" },
          ...times.map(([label, time, fresh]) =>
            React.createElement("div", { key: label }, `${label} ${fmtTime(time, copy)}${time && fresh === false ? (copy === COPY.en ? " · cached" : " · 缓存") : ""}`))));

      if (HostPortal) {
        return React.createElement(HostPortal, {
          onKeyDown: (e) => { if (e?.key === "Escape") onClose?.(); },
        },
          React.createElement("div", { className: "qtpf-backdrop", onClick: onClose }),
          body);
      }
      if (createPortal === null || typeof document === "undefined" || document.body === undefined) return body;
      return React.createElement(React.Fragment, null,
        createPortal(React.createElement("div", { className: "qtpf-backdrop", onClick: onClose }), document.body),
        createPortal(body, document.body));
    }

    /** 本插件注册的 provider id（宿主 config.providerId 的默认值；status.provider.id 到达后以其为准）。 */
    const PROVIDER_ID = "qwen-token-plan-full";

    /**
     * 从徽标容器向上走祖先，在最近的 composer 子树里找模型触发器
     * （ui-model-selection 的 triggerLabel span 内包着 <span data-provider-id>），
     * 读出当前会话选中模型的 provider id。找不到（未选模型/占位文本）返回 null。
     * 菜单选项行挂在 body 门车里，不会被 composer 祖先的子树查询命中。
     */
    function readTriggerProvider(root) {
      if (typeof document === "undefined") return null;
      let node = root;
      while (node && node !== document.body && node.parentElement) {
        const span = node.querySelector?.('[class*="triggerLabel"] [data-provider-id]');
        if (span) return span.getAttribute("data-provider-id");
        node = node.parentElement;
      }
      return null;
    }

    function Entry(props = {}) {
      const copy = pickLocale();
      const [status, setStatus] = React.useState(null);
      // 两个徽标各自的面板：null 关闭，"plan" = 套餐剩余，"budget" = 权益预算。
      const [panel, setPanel] = React.useState(null);
      const [anchor, setAnchor] = React.useState(null);
      // 当前会话选中的模型属于本插件 provider 或观察名单（如手工 qwentokenplan）时显示徽标。
      // v0.4.0：聊天固定走普通线路后徽标必须跟过去——名单由宿主 status.observe.watchedProviders 下发。
      const [mine, setMine] = React.useState(false);
      // DSH 0.3+ 标准会话槽位 props：直接订阅 modelSelection 投影与宿主 Portal，
      // 彻底摆脱对整棵 document.body 的 MutationObserver 轮询（新会话未选型或 0.2.x 仍自动回退 DOM 探测）。
      const hasProjection = typeof props?.useProjection === "function";
      const modelSelection = hasProjection ? props.useProjection("modelSelection") : undefined;
      const projectedProvider = (modelSelection?.next ?? modelSelection?.lastUsed)?.provider ?? null;
      const HostPortal = typeof props?.useDocumentPortal === "function" ? props.useDocumentPortal() : null;
      const badgeRef = React.useRef(null);
      const planBadgeRef = React.useRef(null);
      const containerRef = React.useRef(null);
      const providerIdRef = React.useRef(PROVIDER_ID);
      const watchedRef = React.useRef([PROVIDER_ID]);
      const projectedProviderRef = React.useRef(projectedProvider);
      projectedProviderRef.current = projectedProvider;
      // 乱序/并发请求守卫：防止旧的 GET /status 晚到达覆写较新的 refresh/login 状态，
      // 且后台轮询不得在 doLogin() POST 在途期间提前把 loginBusy 置 false。
      const statusSeqRef = React.useRef(0);
      const lastGeneratedAtRef = React.useRef(0);
      const loginInFlightRef = React.useRef(false);
      const mountedRef = React.useRef(true);
      const abortRef = React.useRef(typeof AbortController === "function" ? new AbortController() : null);
      // 登录会话 UI 态：busy = POST login/logout 在途；loginError = 上一次尝试的失败原因。
      const [loginBusy, setLoginBusy] = React.useState(false);
      const [loginError, setLoginError] = React.useState(null);
      const [refreshError, setRefreshError] = React.useState(null);
      const pendingLoads = React.useRef(0);
      const manualRefreshRef = React.useRef(0);

      React.useEffect(() => {
        mountedRef.current = true;
        if (!abortRef.current || abortRef.current.signal?.aborted) {
          abortRef.current = typeof AbortController === "function" ? new AbortController() : null;
        }
        return () => {
          mountedRef.current = false;
          try { abortRef.current?.abort(); } catch { /* ignore */ }
        };
      }, []);

      // 面板锚定在「点开它的那个徽标」正上方：打开时测量，窗口变化时跟随。
      const measure = React.useCallback(() => {
        const active = panel === "plan" ? planBadgeRef.current : badgeRef.current;
        const el = active ?? badgeRef.current ?? planBadgeRef.current;
        if (!el || typeof window === "undefined") return;
        const rect = el.getBoundingClientRect();
        const right = Math.max(8, Math.min(window.innerWidth - 328, window.innerWidth - rect.right));
        const bottom = Math.max(8, window.innerHeight - rect.top + 8);
        setAnchor({ right, bottom });
      }, [panel]);

      const applyStatus = React.useCallback((seq, data) => {
        if (!data || !mountedRef.current) return false;
        const gen = Number(data?.generatedAt) || 0;
        const lastGen = lastGeneratedAtRef.current;
        if (gen > 0 && lastGen > 0) {
          // 服务端时间戳严格更新时（如慢 POST /refresh 晚于中间一次后台 GET /status 返回），
          // 必须采用更新的快照，不能仅按发起序号丢弃。
          if (gen < lastGen) return false;
          if (gen === lastGen && seq < statusSeqRef.current) return false;
        } else if (seq < statusSeqRef.current) {
          return false;
        }
        if (gen > 0) lastGeneratedAtRef.current = gen;
        if (data?.provider?.id) providerIdRef.current = String(data.provider.id);
        if (Array.isArray(data?.observe?.watchedProviders)) watchedRef.current = data.observe.watchedProviders.map(String);
        const loginState = (data?.auth?.login ?? data?.relogin)?.state;
        const authMode = data?.auth?.mode;
        if (authMode === "aksk" || (authMode === "oauth" && loginState !== "failed")) {
          setLoginError(null);
        }
        // 后台成功后清除上一次手动查询遗留的服务错误，不影响其他项目。
        if (data?.serviceQuotasFresh && !data.serviceQuotaRetryAt && !data.refreshFailed?.includes("serviceQuotas")) {
          setRefreshError(previous => {
            if (!previous?.failed?.includes("serviceQuotas") || !(data.serviceQuotasFetchedAt > previous.at)) return previous;
            const failed = previous.failed.filter(key => key !== "serviceQuotas");
            return failed.length ? { ...previous, failed } : null;
          });
        }
        setStatus(data);
        return true;
      }, []);

      const load = React.useCallback(async (viaRefresh) => {
        if (!viaRefresh && pendingLoads.current) return;
        pendingLoads.current += 1;
        const seq = ++statusSeqRef.current;
        if (viaRefresh) {
          manualRefreshRef.current = seq;
          setRefreshError(null);
        }
        try {
          const data = await request(viaRefresh ? REFRESH : STATUS, viaRefresh ? "POST" : "GET", abortRef.current?.signal);
          if (!mountedRef.current) return;
          if (viaRefresh && manualRefreshRef.current === seq) {
            setRefreshError(data.refreshFailed?.length ? {
              failed: data.refreshFailed, at: data.generatedAt,
              errors: data.refreshErrors && typeof data.refreshErrors === "object" ? data.refreshErrors : {},
            } : null);
          }
          if (!applyStatus(seq, data)) return;
          // 会话不再是 waiting 且 doLogin 不在途时清掉进行中标记。
          const loginState = (data?.auth?.login ?? data?.relogin)?.state;
          if (!loginInFlightRef.current && loginState !== "waiting") setLoginBusy(false);
        } catch (error) {
          if (viaRefresh && mountedRef.current && manualRefreshRef.current === seq && error?.name !== "AbortError") {
            setRefreshError([]);
          }
        } finally {
          pendingLoads.current -= 1;
        }
      }, [applyStatus]);

      const doLogin = React.useCallback(async () => {
        const seq = ++statusSeqRef.current;
        loginInFlightRef.current = true;
        setLoginBusy(true);
        setLoginError(null);
        try {
          // 失败（502）时响应体仍带 login.error 的具体原因，不能用 request() 直接抛掉。
          const signal = buildFetchSignal(REQUEST_TIMEOUT_MS, abortRef.current?.signal);
          const response = await fetch(LOGIN, {
            method: "POST",
            credentials: "same-origin",
            headers: { accept: "application/json" },
            cache: "no-store",
            ...(signal ? { signal } : {}),
          });
          const data = await response.json().catch(() => null);
          if (!mountedRef.current) return;
          if (data) applyStatus(seq, data);
          if (!response.ok || data?.login?.ok !== true) {
            const why = (typeof data?.login?.error === "string" && data.login.error)
              || (typeof data?.login?.message === "string" && data.login.message)
              || (typeof data?.error === "string" && data.error) || `HTTP ${response.status}`;
            setLoginError(why);
          }
        } catch (error) {
          if (!mountedRef.current) return;
          setLoginError(error instanceof Error ? error.message : String(error));
        } finally {
          // waiting 态由 status.auth.login / status.relogin 驱动；按钮进行中标记只覆盖 POST 在途窗口。
          loginInFlightRef.current = false;
          if (mountedRef.current) setLoginBusy(false);
        }
      }, [applyStatus]);

      const cancelLogin = React.useCallback(async () => {
        const seq = ++statusSeqRef.current;
        loginInFlightRef.current = false;
        setLoginBusy(false);
        setLoginError(null);
        try {
          const data = await request(LOGIN_CANCEL, "POST", abortRef.current?.signal);
          if (!mountedRef.current) return;
          applyStatus(seq, data);
        } catch { /* 下轮轮询纠正 */ }
      }, [applyStatus]);

      const doLogout = React.useCallback(async () => {
        const seq = ++statusSeqRef.current;
        loginInFlightRef.current = true;
        setLoginBusy(true);
        setLoginError(null);
        try {
          const data = await request(LOGOUT, "POST", abortRef.current?.signal);
          if (!mountedRef.current) return;
          applyStatus(seq, data);
        } catch (error) {
          if (!mountedRef.current) return;
          setLoginError(error instanceof Error ? error.message : String(error));
        } finally {
          loginInFlightRef.current = false;
          if (mountedRef.current) setLoginBusy(false);
        }
      }, [applyStatus]);

      // 优先读 DSH 0.3 modelSelection 投影；为空（新会话未切换/0.2.x）时退回 DOM 触发器探测。
      const probe = React.useCallback(() => {
        const p = projectedProviderRef.current ?? readTriggerProvider(containerRef.current);
        setMine(p != null && (p === providerIdRef.current || watchedRef.current.includes(p)));
      }, []);

      // status 或 modelSelection 投影到达/更新后重探一次：首帧名单还是默认值，watchedProviders 随首次 load 落地，
      // 不重探的话普通线路要等下一次变更才显示徽标。
      React.useEffect(() => { probe(); }, [status, projectedProvider, probe]);

      // 挂载时拉取一次（发现自定义 providerId 与 watchedProviders）。
      React.useEffect(() => {
        load(false);
      }, [load]);

      // 登录会话等待期：加速轮询（3s），登录成功后面板尽快显示真实数据并停掉快轮；
      // 等待期间暂缓 30s 慢轮，避免两个定时器并发重叠；页面不可见时暂停轮询，切回前台时立即补拉一次。
      const tracking = Boolean(panel && (["queued", "probing"].includes(status?.catalogRefresh?.state) || status?.catalogRefresh?.probing || status?.catalogRefresh?.queued || (!status?.catalogRefresh && status?.provider?.probing)));
      const waiting = (status?.auth?.login ?? status?.relogin)?.state === "waiting";
      React.useEffect(() => {
        if (!mine || waiting) return undefined;
        const timer = setInterval(() => {
          if (typeof document !== "undefined" && document.hidden) return;
          load(false);
        }, tracking ? 2500 : POLL_MS);
        const onVis = () => {
          if (typeof document !== "undefined" && !document.hidden) load(false);
        };
        if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
          document.addEventListener("visibilitychange", onVis);
        }
        return () => {
          clearInterval(timer);
          if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
            document.removeEventListener("visibilitychange", onVis);
          }
        };
      }, [mine, waiting, load, tracking]);

      React.useEffect(() => {
        if (!waiting) return undefined;
        const timer = setInterval(() => load(false), 3_000);
        return () => clearInterval(timer);
      }, [waiting, load]);

      React.useEffect(() => {
        // DSH 0.3+ 已有权威 modelSelection 投影时不再监听整棵 document.body，避免流式输出期高频 DOM 回调。
        if (hasProjection && projectedProvider !== null) return undefined;
        if (typeof document === "undefined" || typeof MutationObserver === "undefined") return undefined;
        probe();
        let timer = null;
        // 节流 400ms：聊天流式输出会高频触发 DOM 变更，探测本身只是小范围查询。
        const schedule = () => {
          if (timer !== null) return;
          timer = setTimeout(() => { timer = null; probe(); }, 400);
        };
        const observer = new MutationObserver(schedule);
        observer.observe(document.body, {
          subtree: true, childList: true, attributes: true,
          attributeFilter: ["data-provider-id"],
        });
        window.addEventListener("focus", schedule);
        return () => {
          if (timer !== null) { clearTimeout(timer); timer = null; }
          observer.disconnect();
          window.removeEventListener("focus", schedule);
        };
      }, [hasProjection, projectedProvider, probe]);

      React.useEffect(() => {
        if (!mine) setPanel(null);
      }, [mine]);

      React.useEffect(() => {
        if (!panel) return undefined;
        const onKey = (e) => { if (e.key === "Escape") setPanel(null); };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
      }, [panel]);

      React.useEffect(() => {
        if (!panel) return undefined;
        measure();
        window.addEventListener("resize", measure);
        window.addEventListener("scroll", measure, true);
        return () => {
          window.removeEventListener("resize", measure);
          window.removeEventListener("scroll", measure, true);
        };
      }, [panel, measure]);

      // 预算关闭时不占输入行位置（没有可管理的东西）。
      if (status && status.enabled === false) return null;

      const paused = Boolean(status?.paused?.any);
      // 徽标只显示「权益」二字（额度明细在面板与悬浮提示里），有权益耗尽时加 ⚠ 提示。
      const label = status ? copy.badge : copy.error;
      const counts = status?.equityCounts ?? [];
      const title = status
        ? `${copy.budgetPanelTitle}\n${copy.tier}: ${status.tier?.specCode ?? "?"}`
          + (counts.length ? `\n${counts.map((c) => `${c.key} ${c.remaining}/${c.quota}${c.unit}`).join("\n")}` : "")
          + (paused ? `\n${copy.pausedEquity}` : "")
        : copy.budgetPanelTitle;

      // 套餐剩余徽标：与控制台同源（网关 usage 的已用百分比取反），Credits 数按月配额折算。
      const { tier, pctLeft, creditsLeft } = planFacts(status);
      const planPctText = pctLeft != null ? pctLeft.toFixed(1) : null;
      const planLabel = planPctText != null ? `${copy.planRemaining} ${planPctText}%` : copy.planUnknown;
      const planTitle = planPctText != null
        ? `${copy.planRemaining} ${planPctText}%${creditsLeft != null ? `\n≈ ${creditsLeft} / ${tier.monthlyCredits} ${copy.credits}` : ""}\n${copy.tier}: ${tier?.specCode ?? "?"}`
        : copy.planPanelTitle;

      // 容器常驻（display:contents 不影响工具栏布局）：隐藏徽标时 probe 仍需要它作定位锚点。
      // 交互仿模型切换弹层：点徽标 = 打开并强制回源刷新（再次点击同一徽标收起）；点面板外 = 关闭。
      const openPanel = (mode) => {
        if (panel === mode) { setPanel(null); return; }
        setPanel(mode);
        load(true);
      };
      return React.createElement("span", { ref: containerRef, style: { display: "contents" } },
        mine ? React.createElement(React.Fragment, null,
          React.createElement("button", {
            type: "button",
            ref: planBadgeRef,
            className: "qtpf-badge plan",
            title: planTitle,
            "aria-expanded": panel === "plan",
            onClick: () => openPanel("plan"),
          }, `◔ ${planLabel}`),
          React.createElement("button", {
            type: "button",
            ref: badgeRef,
            className: `qtpf-badge${paused ? " paused" : ""}`,
            title,
            "aria-expanded": panel === "budget",
            onClick: () => openPanel("budget"),
          }, paused ? `⚠ ${label}` : `⚡ ${label}`),
          panel ? React.createElement(Panel, {
            mode: panel, status, copy, anchor, refreshError, onClose: () => setPanel(null), HostPortal,
            login: { busy: loginBusy, error: loginError, onLogin: doLogin, onCancelLogin: cancelLogin, onLogout: doLogout },
          }) : null)
          : null);
    }

    /** 插件页 API Key 配置窗口：通过 plugins.bundle.config 渲染，输入粘贴时可见，保存后收起并隔离存入 DSH 凭据库。 */
    function ApiKeyConfigSection() {
      const copy = pickLocale();
      const [items, setItems] = React.useState([]);
      const [loading, setLoading] = React.useState(true);
      const [loadError, setLoadError] = React.useState(null);
      const [editing, setEditing] = React.useState({});
      const [drafts, setDrafts] = React.useState({});
      const [busy, setBusy] = React.useState({});
      const [confirmClear, setConfirmClear] = React.useState({});
      const [feedback, setFeedback] = React.useState({});
      const mountedRef = React.useRef(true);
      const busyRef = React.useRef({});

      const load = React.useCallback(async () => {
        setLoading(true);
        setLoadError(null);
        try {
          const data = await requestCredentials("GET");
          if (!mountedRef.current) return;
          setItems(Array.isArray(data.items) ? data.items : []);
        } catch (error) {
          if (!mountedRef.current) return;
          setLoadError(error instanceof Error ? error.message : String(error));
        } finally {
          if (mountedRef.current) setLoading(false);
        }
      }, []);

      React.useEffect(() => {
        mountedRef.current = true;
        load();
        return () => {
          mountedRef.current = false;
        };
      }, [load]);

      const sourceLabel = (source) => {
        if (source === "file") return copy.cfgSrcFile;
        if (source === "env") return copy.cfgSrcEnv;
        if (source === "dotenv") return copy.cfgSrcDotenv;
        if (source === "other") return copy.cfgSrcOther;
        return null;
      };

      const startEdit = (ref) => {
        setDrafts((prev) => ({ ...prev, [ref]: "" }));
        setEditing((prev) => ({ ...prev, [ref]: true }));
        setConfirmClear((prev) => ({ ...prev, [ref]: false }));
        setFeedback((prev) => ({ ...prev, [ref]: null }));
      };

      const cancelEdit = (ref) => {
        setDrafts((prev) => ({ ...prev, [ref]: "" }));
        setEditing((prev) => ({ ...prev, [ref]: false }));
        setFeedback((prev) => ({ ...prev, [ref]: null }));
      };

      const onSave = async (item, event) => {
        if (event && typeof event.preventDefault === "function") event.preventDefault();
        const ref = item.ref;
        if (!item.writable || busy[ref] || busyRef.current[ref]) return;
        const raw = drafts[ref] ?? "";
        const err = validateKeyDraft(raw, copy);
        if (err) {
          setFeedback((prev) => ({ ...prev, [ref]: { kind: "err", text: err } }));
          return;
        }
        busyRef.current[ref] = true;
        setBusy((prev) => ({ ...prev, [ref]: true }));
        setFeedback((prev) => ({ ...prev, [ref]: null }));
        try {
          const data = await requestCredentials("POST", { ref, value: raw.trim() });
          if (!mountedRef.current) return;
          setDrafts((prev) => ({ ...prev, [ref]: "" }));
          setEditing((prev) => ({ ...prev, [ref]: false }));
          setConfirmClear((prev) => ({ ...prev, [ref]: false }));
          if (Array.isArray(data.items)) setItems(data.items);
          setFeedback((prev) => ({ ...prev, [ref]: { kind: "ok", text: copy.cfgSaved } }));
        } catch (error) {
          if (!mountedRef.current) return;
          setFeedback((prev) => ({ ...prev, [ref]: { kind: "err", text: error instanceof Error ? error.message : String(error) } }));
        } finally {
          busyRef.current[ref] = false;
          if (mountedRef.current) setBusy((prev) => ({ ...prev, [ref]: false }));
        }
      };

      const onClear = async (item) => {
        const ref = item.ref;
        if (!item.writable || !item.canClear || busy[ref] || busyRef.current[ref]) return;
        busyRef.current[ref] = true;
        setBusy((prev) => ({ ...prev, [ref]: true }));
        setFeedback((prev) => ({ ...prev, [ref]: null }));
        try {
          const data = await requestCredentials("DELETE", undefined, ref);
          if (!mountedRef.current) return;
          setDrafts((prev) => ({ ...prev, [ref]: "" }));
          setEditing((prev) => ({ ...prev, [ref]: false }));
          setConfirmClear((prev) => ({ ...prev, [ref]: false }));
          if (Array.isArray(data.items)) setItems(data.items);
          setFeedback((prev) => ({ ...prev, [ref]: { kind: "ok", text: copy.cfgCleared } }));
        } catch (error) {
          if (!mountedRef.current) return;
          setFeedback((prev) => ({ ...prev, [ref]: { kind: "err", text: error instanceof Error ? error.message : String(error) } }));
        } finally {
          busyRef.current[ref] = false;
          if (mountedRef.current) setBusy((prev) => ({ ...prev, [ref]: false }));
        }
      };

      return React.createElement("div", { className: "qtpf-cfg", "data-plugin-api-key-config": PACKAGE_NAME },
        React.createElement("div", { className: "qtpf-cfg-head" },
          React.createElement("h4", { className: "qtpf-cfg-title" }, copy.cfgTitle),
          React.createElement("span", { className: "qtpf-cfg-lock" }, `🔒 ${copy.cfgLock}`)),
        React.createElement("p", { className: "qtpf-cfg-sub" }, copy.cfgSubtitle),
        loading
          ? React.createElement("p", { className: "qtpf-cfg-msg" }, copy.cfgLoading)
          : loadError
            ? React.createElement("div", { className: "qtpf-cfg-ctrl" },
                React.createElement("p", { className: "qtpf-cfg-msg err", style: { flex: 1 } }, `${copy.cfgLoadFail}${copy === COPY.en ? ": " : "："}${loadError}`),
                React.createElement("button", { type: "button", className: "qtpf-cfg-btn", onClick: load }, copy.cfgRetry))
            : React.createElement("div", { className: "qtpf-cfg-list" },
                ...items.map((item) => {
                  const meta = copy.cfgKinds[item.kind] ?? { label: item.ref, desc: "", placeholder: copy.cfgErrEmpty };
                  const isEditing = !item.configured || Boolean(editing[item.ref]);
                  const isBusy = Boolean(busy[item.ref]);
                  const draft = drafts[item.ref] ?? "";
                  const fb = feedback[item.ref];
                  const src = sourceLabel(item.source);
                  const confirming = Boolean(confirmClear[item.ref]);
                  return React.createElement("div", { key: item.ref, className: "qtpf-cfg-card", "data-credential-ref": item.ref },
                    React.createElement("div", { className: "qtpf-cfg-card-top" },
                      React.createElement("div", { className: "qtpf-cfg-name-wrap" },
                        React.createElement("span", { className: "qtpf-cfg-name" }, meta.label),
                        React.createElement("span", { className: `qtpf-cfg-tag${item.required ? " req" : ""}` },
                          item.required ? copy.cfgRequired : copy.cfgOptional),
                        src ? React.createElement("span", { className: "qtpf-cfg-tag" }, src) : null),
                      React.createElement("span", { className: `qtpf-cfg-status${item.configured ? " ok" : ""}` },
                        React.createElement("i", { className: "qtpf-cfg-dot", "aria-hidden": "true" }),
                        item.configured ? copy.cfgConfigured : copy.cfgNotConfigured)),
                    React.createElement("p", { className: "qtpf-cfg-desc" },
                      meta.desc,
                      React.createElement("code", { className: "qtpf-cfg-code" }, item.ref)),
                    item.configured && !isEditing
                      ? React.createElement("div", { className: "qtpf-cfg-ctrl" },
                          React.createElement("div", { className: "qtpf-cfg-mask", "aria-label": copy.cfgMaskLabel }, item.masked || MASK_DOTS),
                          React.createElement("button", {
                            type: "button",
                            className: "qtpf-cfg-btn",
                            disabled: !item.writable || isBusy,
                            onClick: () => startEdit(item.ref),
                          }, copy.cfgReplace),
                          item.canClear
                            ? (confirming
                              ? React.createElement(React.Fragment, null,
                                  React.createElement("button", {
                                    type: "button",
                                    className: "qtpf-cfg-btn danger",
                                    disabled: isBusy,
                                    onClick: () => onClear(item),
                                  }, copy.cfgClearConfirm),
                                  React.createElement("button", {
                                    type: "button",
                                    className: "qtpf-cfg-btn",
                                    disabled: isBusy,
                                    onClick: () => setConfirmClear((prev) => ({ ...prev, [item.ref]: false })),
                                  }, copy.cfgCancel))
                              : React.createElement("button", {
                                  type: "button",
                                  className: "qtpf-cfg-btn danger",
                                  disabled: isBusy,
                                  onClick: () => setConfirmClear((prev) => ({ ...prev, [item.ref]: true })),
                                }, copy.cfgClear))
                            : null)
                      : React.createElement("form", { className: "qtpf-cfg-ctrl", onSubmit: (e) => onSave(item, e), autoComplete: "off" },
                          React.createElement("input", {
                            type: "text",
                            className: "qtpf-cfg-input",
                            value: draft,
                            placeholder: meta.placeholder,
                            autoComplete: "off",
                            autoCapitalize: "off",
                            autoCorrect: "off",
                            spellCheck: false,
                            disabled: !item.writable || isBusy,
                            "aria-label": meta.label,
                            "aria-invalid": fb?.kind === "err" ? "true" : "false",
                            "data-isolated-after-save": "true",
                            onChange: (e) => {
                              const next = e?.target?.value ?? "";
                              setDrafts((prev) => ({ ...prev, [item.ref]: next }));
                              if (fb?.kind === "err") setFeedback((prev) => ({ ...prev, [item.ref]: null }));
                            },
                            onKeyDown: (e) => {
                              if (e?.key === "Escape" && item.configured) cancelEdit(item.ref);
                            },
                          }),
                          React.createElement("button", {
                            type: "submit",
                            className: "qtpf-cfg-btn primary",
                            disabled: !item.writable || isBusy || !draft.trim(),
                          }, isBusy ? copy.cfgSaving : copy.cfgSave),
                          item.configured
                            ? React.createElement("button", {
                                type: "button",
                                className: "qtpf-cfg-btn",
                                disabled: isBusy,
                                onClick: () => cancelEdit(item.ref),
                              }, copy.cfgCancel)
                            : null),
                    !item.writable
                      ? React.createElement("p", { className: "qtpf-cfg-msg" }, copy.cfgReadOnly)
                      : (item.configured && !item.canClear && !isEditing
                        ? React.createElement("p", { className: "qtpf-cfg-msg" }, copy.cfgEnvOverrideHint)
                        : null),
                    fb ? React.createElement("p", { className: `qtpf-cfg-msg ${fb.kind}`, role: fb.kind === "err" ? "alert" : "status" }, fb.text) : null);
                })));
    }

    function apply(ctx) {
      ctx.effect(() => {
        if (typeof document === "undefined") return undefined;
        let style = document.querySelector(`style[data-plugin-css="${STYLE_ID}"]`);
        if (style !== null) {
          style.textContent = cssText();
          return () => {};
        }
        style = document.createElement("style");
        style.dataset.plugin = "dsh-qwen-token-plan-full";
        style.dataset.pluginCss = STYLE_ID;
        style.textContent = cssText();
        document.head.appendChild(style);
        return () => { style.remove(); };
      }, "dsh-qwen-token-plan-full: styles");

      const slots = ctx.get("slots");
      if (slots === undefined) {
        ctx.logger?.warn?.(new Error("qwen-token-plan-full: 宿主未提供 slots 服务，徽标无法挂载"));
        return;
      }

      // 插件页配置窗口（DSH 0.3+ plugins.bundle.config 槽位）：先于输入栏徽标注册，
      // 既让插件页直接提供 API Key 录入（保存后收起隔离），也保持既有离线单测对输入栏注册的兼容。
      ctx.effect(() => {
        try {
          return slots.inject("plugins.bundle.config", () => {
            try {
              const dispose = slots.register(
                { name: "plugins.bundle.config", key: PACKAGE_NAME },
                (props) => React.createElement(ApiKeyConfigSection, props),
              );
              return typeof dispose === "function" ? dispose : () => {};
            } catch (error) {
              ctx.logger?.warn?.(new Error(`qwen-token-plan-full: 挂载插件页 API Key 配置失败 —— ${error instanceof Error ? error.message : String(error)}`));
              return () => {};
            }
          });
        } catch {
          return () => {};
        }
      }, "dsh-qwen-token-plan-full: bundle config");

      // 座位交接三要件（同 token-plan-quota 的实机结论）：同一时刻只挂一座、
      // disposer 释放占位、更优座位后到能接手。order 41 = 排在额度徽标（40）右边。
      const BadgeEntry = (props) => React.createElement(Entry, props);
      const seats = [
        { name: "conversation.input.right", order: 41, entry: BadgeEntry },
        { name: "conversation.input.left", order: 41, entry: BadgeEntry },
        { name: "conversation.input.dock", order: 41, entry: BadgeEntry },
      ];
      let live = null;
      for (const [index, seat] of seats.entries()) {
        ctx.effect(() => slots.inject(seat.name, () => {
          if (live !== null && live.index <= index) return () => {};
          if (live !== null) {
            const previous = live;
            live = null;
            try { previous.dispose(); } catch { /* 让位给更优座位，卸载幂等 */ }
          }
          try {
            const dispose = slots.register({ name: seat.name, id: "qwen-token-plan-full", order: seat.order }, seat.entry);
            const release = typeof dispose === "function" ? dispose : () => {};
            live = { index, name: seat.name, dispose: release };
            return () => {
              if (live !== null && live.index === index) live = null;
              try { release(); } catch { /* 幂等 */ }
            };
          } catch (error) {
            live = null;
            ctx.logger?.warn?.(new Error(`qwen-token-plan-full: 挂载到 ${seat.name} 失败 —— ${error instanceof Error ? error.message : String(error)}`));
            return () => {};
          }
        }), `dsh-qwen-token-plan-full: ${seat.name}`);
      }
    }

    exports.apply = apply;
    // 动态插件的 fiber 只看得见声明过的服务（0.1.2 起硬规则）：slots 是徽标唯一硬依赖。
    exports.inject = ["slots"];
    return module.exports;
  },
});

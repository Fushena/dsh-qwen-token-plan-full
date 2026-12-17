import { attributionHeaders } from "@deepseek-ai/dsh-llm";
import { randomUUID } from "node:crypto";
import dns from "node:dns";
import { mkdir, readFile, stat, realpath, open, rename, unlink } from "node:fs/promises";
import { join, extname, resolve, sep } from "node:path";
import { resolveApiKey } from "./apikey.js";

const IMAGE_TIMEOUT_MS = 300_000;   // qwen-image-3.0-pro 实测 ~60s，留足余量
const VIDEO_TIMEOUT_MS = 900_000;   // wan3.0-video 实测 ~3.5min，轮询上限 15min
const POLL_INTERVAL_MS = 10_000;

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error("aborted")); return; }
    const timer = setTimeout(() => { signal?.removeEventListener?.("abort", onAbort); resolve(); }, ms);
    function onAbort() { clearTimeout(timer); reject(signal?.reason ?? new Error("aborted")); }
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

async function resolveWorkDir(ctx, exec) {
  const wd = ctx.get?.("workingDirectory");
  if (wd) {
    if (exec?.agent && typeof wd.ensure === "function") return await wd.ensure(exec.agent, exec.signal);
    const fallback = typeof wd.defaultDirectory === "function" ? wd.defaultDirectory() : wd.defaultDirectory;
    if (typeof fallback === "string" && fallback) return fallback;
  }
  return process.cwd();
}

function stamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function extFromContentType(contentType, fallback) {
  const ct = String(contentType ?? "").toLowerCase();
  if (ct.includes("png")) return "png";
  if (ct.includes("jpeg") || ct.includes("jpg")) return "jpg";
  if (ct.includes("webp")) return "webp";
  if (ct.includes("gif")) return "gif";
  if (ct.includes("mp4")) return "mp4";
  // 音频（TTS 落盘）：wav/x-wav、mpeg/mp3、ogg、aac、flac。
  if (ct.includes("wav")) return "wav";
  if (ct.includes("mpeg") || ct.includes("mp3")) return "mp3";
  if (ct.includes("ogg")) return "ogg";
  if (ct.includes("aac")) return "aac";
  if (ct.includes("flac")) return "flac";
  return fallback;
}

const REF_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

/** 按**实际内容魔数**判图片类型（不是扩展名）：PNG 89504E47 / JPEG FFD8FF / WebP RIFF????WEBP。 */
function sniffImageMime(buf) {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
}

/**
 * 参考图安全装载（2026-11-18 修复缺陷 A+D）。旧实现不校验扩展名/内容/目录，直接 readFile
 * 任意绝对路径塞进上游请求体 —— 提示注入即可把 .env 等任意本地文件逐字节外发（实测）。
 * 四道闸，全部失败即抛明确中文错误，绝不静默降级成「没有参考图」：
 *  ① 扩展名白名单 .png/.jpg/.jpeg/.webp；
 *  ② 限制在会话工作目录内：path.resolve 归一 + realpath 收口（.. 穿越与符号链接都按
 *     **真实路径**比对；工作目录自身也 realpath，否则 macOS /var→/private/var 会误判）；
 *  ③ 先 stat 判「普通文件 + 大小 ≤ IMAGE_MAX_BYTES」再读（旧实现先 readFile 再判大小，
 *     150MB 文件在被拒前已整个进内存）；
 *  ④ 魔数校验真实内容，mime 由内容决定（扩展名可以撒谎，内容不会）。
 */
async function loadReferenceImage(ctx, exec, refPath) {
  const ext = extname(refPath).toLowerCase();
  if (!REF_IMAGE_EXTS.has(ext)) {
    throw new Error(`参考图扩展名不在白名单内（仅允许 .png/.jpg/.jpeg/.webp）：${refPath}`);
  }
  const workDir = await resolveWorkDir(ctx, exec);
  const realWorkDir = await realpath(resolve(workDir));
  let realRef;
  try {
    realRef = await realpath(resolve(workDir, refPath));
  } catch {
    throw new Error(`参考图不存在或无法访问：${refPath}`);
  }
  // 前缀比对带 sep 边界：/a/b 不能匹配 /a/bc；等于工作目录本身也不行（那是目录不是图）。
  if (realRef !== realWorkDir && !realRef.startsWith(realWorkDir + sep)) {
    throw new Error(`参考图越出会话工作目录（.. 穿越或符号链接指向外部），已拒绝：${refPath}`);
  }
  const pre = await stat(realRef);
  if (!pre.isFile()) throw new Error(`参考图必须是普通文件（目录/设备/管道等一律拒绝）：${refPath}`);
  if (pre.size > IMAGE_MAX_BYTES) throw new Error(`参考图过大（${pre.size} 字节，上限 ${IMAGE_MAX_BYTES}）`);
  const fh = await open(realRef, "r");
  let buf;
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error(`参考图必须是普通文件（目录/设备/管道等一律拒绝）：${refPath}`);
    if (st.size > IMAGE_MAX_BYTES) throw new Error(`参考图过大（${st.size} 字节，上限 ${IMAGE_MAX_BYTES}）`);
    buf = await fh.readFile();
  } finally {
    await fh.close().catch(() => {});
  }
  const mime = sniffImageMime(buf);
  if (!mime) throw new Error(`参考图内容校验失败：魔数不是有效的 PNG/JPEG/WebP 图片：${refPath}`);
  return { buf, mime };
}

/**
 * 下载生成结果的安全约束（2026-11-10 安全审计，2026-11-18 加固）。
 *
 * URL 来自**上游响应**（output.choices[].image / output.video_url），是外部数据：
 *  - 协议必须 https：http:// 或 file:// 会让一个被投毒的上游响应把宿主当成代理/本地读取器；
 *  - 主机不能是本机/内网地址：否则就是 SSRF，可打到本机任意服务（127.0.0.1、10.x…）；
 *  - 大小有上限：旧实现把整个响应累积进内存（实测 64MB→RSS+184MB），现改为边读边写盘，
 *    内存占用与文件大小无关；超限立即 cancel 底层流。
 *
 * 域名必须 DNS 解析后再判（2026-11-18 修复，旧注释「不做 DNS 解析」方向反了）：
 * localtest.me 这类**公网域名** A 记录指向 127.0.0.1，只判字面量等于放行（实测下载成功）。
 * 解析失败/无结果 → 放行 + warn（lead 复核定稿，非 fail-closed）：直连时解析不了 fetch 自己
 * 也连不上，fail-closed 无安全收益；而跨境代理场景 ProxyAgent 由代理侧解析主机名，本地 DNS
 * 对境外 CDN 可能污染/失败，fail-closed 会打死合法下载。真正判据是「解析成功且任一地址私网」。
 *
 * 残留风险（已知且接受，不假装解决）：① 走代理时本地 DNS 校验只是 best-effort，代理侧解析
 * 绕不过；② DNS rebinding / TOCTOU：lookup 校验与 fetch 建连是两次独立解析，攻击者控制的
 * 权威 DNS 可在两次之间切换答案（校验时公网、连接时内网）。彻底封堵需把校验 IP 钉进连接
 *（自定义 undici dispatcher 的 connect.lookup），但 fetchImpl 可能经 ProxyAgent（lib/proxy.js），
 * 钉 IP 会破坏代理转发/SNI/证书校验。权衡：选择「每一跳都解析校验 + 写明残留风险」，把利用
 * 门槛抬到「需控制目标域名权威 DNS 且赢得两次解析间的竞态」，不做假性根治。
 */
const IMAGE_MAX_BYTES = 10 * 1024 * 1024;     // 单张图片上限 10MB
const VIDEO_MAX_BYTES = 200 * 1024 * 1024;    // 单个视频上限 200MB
const TTS_MAX_BYTES = 50 * 1024 * 1024;       // 单段语音上限 50MB（2万字符 wav 远小于此）
const TTS_TIMEOUT_MS = 120_000;               // TTS 流式合成实测数秒，留足余量

/** IPv4 点分四段 → [a,b,c,d]；不是合法 IPv4 字面量返回 null。 */
function parseIpv4Literal(text) {
  const parts = String(text).split(".");
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function isPrivateIpv4([a, b, c, d]) {
  if (a === 0) return true;                          // 0.0.0.0/8 本网段/未指定
  if (a === 127) return true;                        // 127.0.0.0/8
  if (a === 10) return true;                         // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true;   // 172.16-31.x
  if (a === 192 && b === 168) return true;            // 192.168.x
  if (a === 169 && b === 254) return true;            // 169.254.x（链路本地）
  // 2026-11-18 补齐（实测旧黑名单放行）：
  if (a === 100 && b >= 64 && b <= 127) return true;  // 100.64.0.0/10 CGNAT（Tailscale 就用这段）
  if (a === 192 && b === 0 && c === 0) return true;   // 192.0.0.0/24 IETF 协议分配
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a >= 224 && a <= 239) return true;              // 224.0.0.0/4 组播
  if (a >= 240) return true;                          // 240.0.0.0/4 保留/受限广播（含 255.255.255.255）
  return false;
}

/**
 * IPv6 字面量 → 8 个 16 位组；不是合法 IPv6 返回 null。
 * 支持 :: 压缩、末尾内嵌 IPv4（::ffff:127.0.0.1）、%zone 后缀（剥掉再判）。
 */
function parseIpv6Literal(text) {
  let s = String(text);
  const pct = s.indexOf("%");
  if (pct >= 0) s = s.slice(0, pct);
  if (!s.includes(":")) return null;
  const lastColon = s.lastIndexOf(":");
  const tail = s.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIpv4Literal(tail);
    if (!v4) return null;
    const g0 = ((v4[0] << 8) | v4[1]).toString(16);
    const g1 = ((v4[2] << 8) | v4[3]).toString(16);
    s = s.slice(0, lastColon + 1) + g0 + ":" + g1;
  }
  let parts;
  const dbl = s.indexOf("::");
  if (dbl >= 0) {
    if (s.indexOf("::", dbl + 1) >= 0) return null; // 只允许一个 ::
    const head = s.slice(0, dbl) ? s.slice(0, dbl).split(":") : [];
    const rest = s.slice(dbl + 2) ? s.slice(dbl + 2).split(":") : [];
    const missing = 8 - head.length - rest.length;
    if (missing < 1) return null; // :: 至少要展开一组
    parts = [...head, ...Array(missing).fill("0"), ...rest];
  } else {
    parts = s.split(":");
    if (parts.length !== 8) return null;
  }
  const groups = [];
  for (const p of parts) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(p)) return null;
    groups.push(parseInt(p, 16));
  }
  return groups.length === 8 ? groups : null;
}

function isPrivateIpv6(text) {
  const g = parseIpv6Literal(text);
  if (!g) return false;
  if (g.every((x, i) => (i < 7 ? x === 0 : x === 1))) return true; // ::1 回环
  if (g.every((x) => x === 0)) return true;                        // :: 未指定
  // IPv4-mapped ::ffff:a.b.c.d 与 IPv4-compatible ::a.b.c.d：内嵌 IPv4 按同一黑名单判。
  // new URL 会把 ::ffff:127.0.0.1 规范化成 ::ffff:7f00:1，所以必须按组判而不是按字符串。
  const mapped = g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff;
  const compatible = g.slice(0, 6).every((x) => x === 0) && (g[6] !== 0 || g[7] !== 0);
  if (mapped || compatible) {
    return isPrivateIpv4([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff]);
  }
  // IPv4-translated ::ffff:0:a.b.c.d（RFC 2765）、NAT64 64:ff9b::/96（RFC 6052）、
  // 本地 NAT64 64:ff9b:1::/48（RFC 8215）、6to4 2002::/16（RFC 3056）与 Teredo 2001::/32（RFC 4380）。
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) return true;
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return true;
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true;
  if (g[0] === 0x2002) return true;
  if (g[0] === 0x2001 && g[1] === 0x0000) return true;
  const firstByte = g[0] >> 8;
  if (firstByte === 0xff) return true;                             // ff00::/8 组播
  if (firstByte === 0xfc || firstByte === 0xfd) return true;       // fc00::/7 ULA
  if (g[0] >= 0xfe80 && g[0] <= 0xfebf) return true;               // fe80::/10 链路本地
  if (g[0] >= 0xfec0 && g[0] <= 0xfeff) return true;               // fec0::/10 站点本地（已废弃，仍属内网）
  return false;
}

/**
 * 字面量主机名是不是本机/内网（SSRF 面）：
 * localhost/*.localhost、0.0.0.0/8、127.x、10.x、172.16-31.x、192.168.x、169.254.x、240.0.0.0/4，
 * 以及 IPv6 的 ::1、::、IPv4-mapped/compatible/translated、NAT64 64:ff9b::/96、64:ff9b:1::/48、
 * 6to4 2002::/16、Teredo 2001::/32、ff00::/8、fc00::/7 ULA、fe80::/10 链路本地、fec0::/10 站点本地。
 * 空主机名按 fail-closed 视为不可信（返回 true）。
 */
export function isPrivateHostLiteral(hostname) {
  const host = String(hostname ?? "").trim().toLowerCase();
  if (host === "") return true;
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (bare === "localhost" || bare === "localhost." || bare.endsWith(".localhost") || bare.endsWith(".localhost.")) return true;
  if (bare.includes(":")) return isPrivateIpv6(bare);
  const octets = parseIpv4Literal(bare);
  return octets ? isPrivateIpv4(octets) : false;
}

/**
 * 解析并校验下载 URL（**同步**）：仅 https + 禁止内嵌凭据 + 主机不是本机/内网字面量。抛错即拒绝。
 * 必须保持同步返回 URL：既有测试 test/route-guard.test.mjs:152 用 assert.throws 同步断言、
 * :153 直接取返回值 .hostname —— 这两条钉死了同步契约，不能改成 async。
 * DNS 加固放在 download 的异步路径里（assertHostDnsSafe），不污染这个同步函数。
 */
export function assertDownloadUrl(raw) {
  let url;
  try { url = new URL(String(raw ?? "")); } catch { throw new Error(`下载地址不是合法 URL：${String(raw ?? "").slice(0, 120)}`); }
  const safeDisplay = `${url.protocol}//${url.host}${url.pathname}`;
  if (url.protocol !== "https:") throw new Error(`拒绝下载非 https 结果（${url.protocol}）：${safeDisplay.slice(0, 160)}`);
  if (url.username || url.password) throw new Error(`拒绝下载含内嵌凭据的 URL：${safeDisplay.slice(0, 160)}`);
  if (isPrivateHostLiteral(url.hostname)) throw new Error(`拒绝下载本机/内网地址的生成结果：${url.hostname}`);
  return url;
}

/**
 * 非字面量域名的 DNS 加固（2026-11-18 修复缺陷 C）：解析所有 A/AAAA，任一落在私网即拒。
 * localtest.me 这类**公网域名** A 记录指向 127.0.0.1，只判字面量等于放行（实测下载成功）。
 * 由 download 在每一跳 await 调用（重定向每跳都重新解析校验）。
 *
 * 解析失败的取舍（lead 复核定稿：放行 + warn，不是 fail-closed）：
 *  - 直连场景 fail-closed 不增加任何安全性：域名真解析不了，紧接着的 fetch 自己也连不上，
 *    SSRF 无从发生；
 *  - 而本插件核心场景是跨境挂代理：ProxyAgent 把**主机名交给代理去解析**，本地 DNS 对
 *    境外 CDN 域名可能污染/失败，fail-closed 会把合法境外产物下载整片打死。
 * 真正有价值的判据是「解析成功且任一地址落在私网」。
 * 残留风险（已知且接受，不假装解决）：① 走代理时本地 DNS 校验只是 best-effort，代理侧
 * 解析绕不过；② DNS rebinding：lookup 校验与 fetch 建连是两次独立解析，存在时间窗
 *（校验时公网、连接时内网）。彻底封堵需把校验 IP 钉进连接（自定义 undici dispatcher 的
 * connect.lookup），但会破坏 ProxyAgent 转发/SNI/证书校验，权衡后不做假性根治。
 */
/**
 * 198.18.0.0/15 是 RFC2544 基准测试保留段，**不是真实内网**；Clash/Surge 等代理的
 * fake-IP 模式会把它作为公网域名的本地映射地址返回。故仅当主机名是 IP 字面量时才按
 * 私网拦（C1 测试钉死）；域名经 DNS 解析落到该段时放行 + warn（与 C3 解析失败放行同理：
 * 本地 DNS 已被代理接管，真实路由由代理侧决定，fail-closed 会打死合法下载）。
 * 真内网段（127/10/172.16/192.168/169.254/CGNAT/::1/ULA…）仍一律拒绝。
 */
function isBenchmarkIpv4(text) {
  const octets = parseIpv4Literal(String(text ?? ""));
  return !!octets && octets[0] === 198 && (octets[1] === 18 || octets[1] === 19);
}

async function assertHostDnsSafe(url, logger, signal) {
  const host = url.hostname;
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  // 字面量（IPv4/IPv6/localhost）不做 DNS：既快又避免对 IP 字面量无谓解析（既有测试钉死）。
  const isLiteral = parseIpv4Literal(bare) !== null || parseIpv6Literal(bare) !== null
    || bare === "localhost" || bare === "localhost.";
  if (isLiteral) return;
  if (signal?.aborted) throw signal.reason ?? new Error("下载已取消");
  let answers;
  let onAbort;
  try {
    // 属性方式调用（非命名导入绑定），便于测试在 node:dns.promises.lookup 边界 mock。
    const lookupPromise = dns.promises.lookup(bare, { all: true, verbatim: true });
    if (signal) {
      lookupPromise.catch(() => {});
      answers = await new Promise((resolve, reject) => {
        if (signal.aborted) { reject(signal.reason ?? new Error("下载已取消")); return; }
        onAbort = () => reject(signal.reason ?? new Error("下载已取消"));
        signal.addEventListener("abort", onAbort, { once: true });
        lookupPromise.then(resolve, reject);
      });
    } else {
      answers = await lookupPromise;
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    logger?.warn?.(`下载域名本地 DNS 解析失败（${err?.code ?? "unknown"}），放行交由连接层/代理处理：${host}`);
    return;
  } finally {
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
  if (!Array.isArray(answers) || answers.length === 0) {
    logger?.warn?.(`下载域名无本地 DNS 解析结果，放行交由连接层/代理处理：${host}`);
    return;
  }
  for (const ans of answers) {
    const addr = String(ans?.address ?? "");
    if (isPrivateHostLiteral(addr)) {
      // 代理 fake-IP（198.18.0.0/15）：域名解析到该段是代理本地映射，非真实内网，放行 + warn。
      if (isBenchmarkIpv4(addr)) {
        logger?.warn?.(`下载域名解析到代理 fake-IP 段（198.18.0.0/15），放行交由代理路由：${host}（${addr}）`);
        continue;
      }
      throw new Error(`拒绝下载本机/内网地址的生成结果：${host}（解析到 ${addr}）`);
    }
  }
}

/** HTTP 响应 Content-Type 是否明确为非媒体错误页（文本/JSON/XML/HTML）。 */
function isRejectedMediaContentType(contentType) {
  const ct = String(contentType ?? "").split(";")[0].trim().toLowerCase();
  if (!ct) return false;
  return ct.startsWith("text/")
    || ct === "application/json"
    || ct === "application/xml"
    || ct === "application/xhtml+xml"
    || ct.endsWith("+json")
    || ct.endsWith("+xml");
}

/**
 * 魔数/错误页嗅探：即使上游谎报 image/png 或 application/octet-stream，
 * 也要拦截明显的 HTML / XML / JSON 错误页（避免把 200 错误页存成 .png/.mp4/.wav）。
 */
function looksLikeErrorPage(sampleBuf) {
  if (!sampleBuf || sampleBuf.length === 0) return false;
  let offset = 0;
  // 跳过 UTF-8 BOM
  if (sampleBuf.length >= 3 && sampleBuf[0] === 0xef && sampleBuf[1] === 0xbb && sampleBuf[2] === 0xbf) {
    offset = 3;
  }
  const text = sampleBuf.subarray(offset, Math.min(sampleBuf.length, offset + 512)).toString("utf8").trimStart();
  if (text === "") return false;
  const lower = text.toLowerCase();
  if (lower.startsWith("<!doctype html") || lower.startsWith("<html") || lower.startsWith("<?xml") || lower.startsWith("<error")) {
    return true;
  }
  if (text.startsWith("{")) {
    // 完整或截断的 JSON 对象载荷（常见 OSS / 网关错误体：{"code":...} / {"error":...} / {"RequestId":...}）。
    if (/^\{\s*"[^"]+"\s*:/.test(text)) return true;
  }
  return false;
}

/**
 * 把 *.aliyuncs.com 的 http:// OSS 结果 URL 升级为 https://（并清掉显式 :80 端口），
 * 其余域名的 http:// 原样返回，交由 download 的 https 闸 fail-closed 拒绝。
 */
export function upgradeAliyuncsHttps(raw) {
  if (typeof raw !== "string" || !/^http:\/\//i.test(raw)) return raw;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" || !/\.aliyuncs\.com$/i.test(parsed.hostname)) return raw;
    parsed.protocol = "https:";
    if (parsed.port === "80") parsed.port = "";
    return parsed.href;
  } catch {
    return raw;
  }
}

/**
 * 流式读取响应体并**边读边写盘**（2026-11-18 修复缺陷 B）。
 * 旧实现把 chunks 累积进内存再 Buffer.concat（实测 64MB→RSS+184MB，200MB 上限≈600MB）；
 * 现在每个 chunk 立即写入临时文件句柄，内存占用与文件大小无关。
 * 保留：content-length 预检（在读流/开文件之前）、累计上限、超限立即 cancel 底层流。
 * 额外收集首段样本用于 HTML/XML/JSON 错误页嗅探。
 * 返回写入字节数；临时文件的清理/改名由调用方 download 负责。
 */
/** 完整写出整块字节（防止 POSIX write(2) short-write 静默截断）。 */
async function writeAll(fh, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  let offset = 0;
  while (offset < buf.length) {
    const { bytesWritten } = await fh.write(buf, offset, buf.length - offset);
    if (!bytesWritten) throw new Error("写入磁盘失败（0 bytes written）");
    offset += bytesWritten;
  }
}

async function streamBodyToFile(response, maxBytes, signal, tmpPath) {
  const declared = Number(response.headers?.get?.("content-length"));
  const encoding = String(response.headers?.get?.("content-encoding") ?? "").trim().toLowerCase();
  const isCompressed = encoding !== "" && encoding !== "identity";
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`生成结果过大（声明 ${declared} 字节，上限 ${maxBytes} 字节），已拒绝下载`);
  }
  const body = response.body;
  const fh = await open(tmpPath, "w");
  let total = 0;
  const sniffChunks = [];
  let sniffBytes = 0;
  let sniffed = false;
  try {
    if (!body) return 0;
    const reader = body.getReader();
    try {
      while (true) {
        if (signal?.aborted) throw signal.reason ?? new Error("下载已取消");
        const { value, done } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          // 超限立刻放弃：取消底层流，不让后面的字节继续进内存/进盘。
          throw new Error(`生成结果超过大小上限（>${maxBytes} 字节），已中断下载`);
        }
        if (!sniffed) {
          const take = Math.min(value.byteLength, 512 - sniffBytes);
          if (take > 0) {
            sniffChunks.push(Buffer.from(value.subarray(0, take)));
            sniffBytes += take;
          }
          if (sniffBytes >= 64) {
            sniffed = true;
            if (looksLikeErrorPage(Buffer.concat(sniffChunks))) {
              throw new Error("下载生成结果失败：响应内容疑似 HTML/XML/JSON 错误页，已拒绝保存");
            }
          }
        }
        await writeAll(fh, value); // 逐块落盘，不在内存累积
      }
      if (!sniffed && sniffBytes > 0 && looksLikeErrorPage(Buffer.concat(sniffChunks))) {
        throw new Error("下载生成结果失败：响应内容疑似 HTML/XML/JSON 错误页，已拒绝保存");
      }
      // 响应带 Content-Encoding（如 gzip）时 undici 已透明解压，解压后字节数与压缩 Content-Length
      // 天然不等；仅未压缩响应才做精确长度截断校验。
      if (!isCompressed && Number.isFinite(declared) && declared > 0 && total !== declared) {
        throw new Error(`下载生成结果失败：响应被截断（声明 ${declared} 字节，实际仅收到 ${total} 字节）`);
      }
    } finally {
      void reader.cancel().catch(() => {});
      try { reader.releaseLock(); } catch { /* 已释放 */ }
    }
    return total;
  } finally {
    await fh.close().catch(() => {});
  }
}

const MAX_DOWNLOAD_REDIRECTS = 5;

export async function download(fetchImpl, url, dir, prefix, fallbackExt, signal, maxBytes = IMAGE_MAX_BYTES, logger) {
  // 手动跟随重定向、每一跳都重新过 SSRF 校验（字面量同步判 + 域名 DNS 异步判）：
  // 默认 redirect:follow 只在第一跳校验，被投毒的上游 302 → http://127.0.0.1/… 或
  // → 内网域名就能绕过（2026-11-13/18 审计）。
  let safeUrl = assertDownloadUrl(url);
  await assertHostDnsSafe(safeUrl, logger, signal);
  let response;
  for (let hops = 0; ; hops += 1) {
    response = await fetchImpl(safeUrl.href, { signal, redirect: "manual" });
    const status = response.status;
    const location = response.headers?.get?.("location");
    if (status >= 300 && status < 400 && location) {
      if (hops >= MAX_DOWNLOAD_REDIRECTS) {
        try { await response.body?.cancel?.(); } catch { /* best effort */ }
        throw new Error(`下载生成结果的重定向超过 ${MAX_DOWNLOAD_REDIRECTS} 跳，已拒绝`);
      }
      let nextUrl;
      try {
        nextUrl = assertDownloadUrl(new URL(location, safeUrl).href);
        await assertHostDnsSafe(nextUrl, logger, signal);
      } catch (err) {
        try { await response.body?.cancel?.(); } catch { /* best effort */ }
        throw err;
      }
      // 放弃中间跳的响应体，别让连接挂着等 GC。
      try { await response.body?.cancel?.(); } catch { /* best effort */ }
      safeUrl = nextUrl;
      continue;
    }
    break;
  }
  if (!response.ok) {
    try { await response.body?.cancel?.(); } catch { /* best effort */ }
    throw new Error(`下载生成结果失败：HTTP ${response.status}`);
  }
  const contentType = response.headers?.get?.("content-type");
  if (isRejectedMediaContentType(contentType)) {
    try { await response.body?.cancel?.(); } catch { /* best effort */ }
    throw new Error(`下载生成结果失败：响应 Content-Type（${contentType}）不是媒体文件，已拒绝保存`);
  }
  const ext = extFromContentType(contentType, fallbackExt);
  await mkdir(dir, { recursive: true });
  // 最终命名沿用既有逻辑（本地生成，无穿越问题）；先写临时 .part 再 rename，
  // 失败路径清理临时文件，绝不留下半截产物冒充成功结果。
  const path = join(dir, `${prefix}-${stamp()}-${randomUUID().slice(0, 8)}.${ext}`);
  const tmpPath = `${path}.part-${randomUUID().slice(0, 8)}`;
  let total;
  try {
    total = await streamBodyToFile(response, maxBytes, signal, tmpPath);
    if (total <= 0) {
      throw new Error("下载生成结果失败：响应内容为空（0 字节），已拒绝保存");
    }
    await rename(tmpPath, path);
  } catch (err) {
    await unlink(tmpPath).catch(() => {}); // 清理半截临时文件
    try { await response.body?.cancel?.(); } catch { /* best effort */ }
    throw err;
  }
  return { path, bytes: total };
}

async function postJson(fetchImpl, url, key, body, headers = {}, signal) {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { ...attributionHeaders(), Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal,
  });
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  if (!response.ok) {
    const message = json?.message ?? json?.error?.message ?? text.slice(0, 400);
    throw new Error(`Token Plan API HTTP ${response.status}：${message}`);
  }
  return json ?? {};
}

/** 兼容三种响应形状：compatible-mode {type:"image",image} / {type:"image_url"} 与原生多模态 {image:url}（无 type）。 */
function extractImageUrls(json) {
  const urls = [];
  const choices = json?.output?.choices ?? json?.choices ?? [];
  for (const choice of choices) {
    const content = choice?.message?.content;
    if (Array.isArray(content)) {
      for (const part of content) {
        if (part?.type === "image" && typeof part.image === "string") urls.push(part.image);
        else if (part?.type === "image_url" && typeof part.image_url?.url === "string") urls.push(part.image_url.url);
        else if (part?.type === undefined && typeof part?.image === "string") urls.push(part.image);
      }
    }
  }
  return urls;
}

function textBlock(text) {
  return { type: "text", text };
}

/** 上游 schema 的属性名集合（小写），用于按语义匹配而不写死某家的字段名。 */
function schemaKeys(schema) {
  const props = schema?.properties;
  return props && typeof props === "object" ? Object.keys(props) : [];
}

/** 在候选名里挑第一个真实存在的属性名；都不在则返回 undefined（宁可不传也不瞎塞）。 */
function pickKey(keys, candidates) {
  const lower = new Map(keys.map((key) => [key.toLowerCase(), key]));
  for (const candidate of candidates) {
    const hit = lower.get(candidate.toLowerCase());
    if (hit) return hit;
  }
  return undefined;
}

/**
 * 从 MCP 工具结果里取图片：URL 优先（可复用既有 SSRF 下载闸），
 * 其次内联 base64（宿主适配器已把图片投影成 attachments，这里再落一份到工作目录）。
 * 先查 structuredContent，有结果就不再重复扫 content；inline 去重；避免从非图片字段抓无关 URL。
 */
export function extractMcpImages(value) {
  if (value?.isError === true) return { urls: [], inline: [] };
  const urls = [];
  const fallbackUrls = [];
  const inline = [];
  const seenUrls = new Set();
  const seenFallback = new Set();
  const seenInline = new Set();
  const IMAGE_URL_FIELD = /^(image_?urls?|urls?|images?|output_?images?|result|results|output|items|files?)$/i;
  const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif)(\?|$)/i;

  const pushUrl = (raw) => {
    const text = String(raw ?? "").trim();
    if (!/^https?:\/\//i.test(text) || seenUrls.has(text)) return;
    seenUrls.add(text);
    urls.push(text);
  };
  const pushFallback = (raw) => {
    const text = String(raw ?? "").trim();
    if (!/^https?:\/\//i.test(text) || seenUrls.has(text) || seenFallback.has(text)) return;
    seenFallback.add(text);
    fallbackUrls.push(text);
  };
  const pushInline = (data, mime) => {
    const raw = String(data ?? "");
    if (!raw) return;
    const key = `${mime}:${raw}`;
    if (seenInline.has(key)) return;
    seenInline.add(key);
    inline.push({ data: raw, mime });
  };
  const walk = (node, depth = 0, allowBareUrl = false) => {
    if (depth > 6 || node == null) return;
    if (typeof node === "string") {
      const trimmed = node.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        try { walk(JSON.parse(trimmed), depth + 1, false); return; } catch { /* 不是 JSON，落到正则 */ }
      }
      for (const hit of node.match(/https?:\/\/[^\s"'<>)\\]+/g) ?? []) {
        if (allowBareUrl) pushUrl(hit);
        else if (IMAGE_EXT_RE.test(hit)) pushFallback(hit);
      }
      return;
    }
    if (Array.isArray(node)) { for (const item of node) walk(item, depth + 1, allowBareUrl); return; }
    if (typeof node !== "object") return;
    if (node.type === "image" && typeof node.data === "string") {
      pushInline(node.data, String(node.mimeType ?? "image/png"));
    }
    if (node.type === "text" && typeof node.text === "string") {
      const trimmed = node.text.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        try { walk(JSON.parse(trimmed), depth + 1, false); } catch { walk(node.text, depth + 1, false); }
      } else {
        for (const hit of node.text.match(/https?:\/\/[^\s"'<>)\\]+/g) ?? []) {
          if (IMAGE_EXT_RE.test(hit)) pushUrl(hit);
          else pushFallback(hit);
        }
      }
      return;
    }
    for (const [key, item] of Object.entries(node)) {
      if (node.type === "image" && key === "data") continue;
      const isImageKey = IMAGE_URL_FIELD.test(key);
      if (typeof item === "string" && isImageKey) {
        walk(item, depth + 1, true);
      } else {
        walk(item, depth + 1, isImageKey);
      }
    }
  };
  walk(value?.structuredContent);
  if (urls.length === 0 && inline.length === 0) {
    walk(value?.content);
  }
  return { urls: urls.length > 0 ? urls : fallbackUrls, inline };
}

/** 内联 base64 图片落盘（前置编码长度校验 + 魔数校验 + 原子临时文件写入 + 失败清理）。 */
async function saveInlineImage(dir, prefix, block, maxBytes) {
  const raw = String(block?.data ?? "").replace(/\s+/g, "");
  if (!raw) throw new Error("MCP 返回的图片数据为空");
  const maxEncoded = Math.ceil(maxBytes / 3) * 4 + 4;
  if (raw.length > maxEncoded) {
    throw new Error(`生成结果超过大小上限（>${maxBytes} 字节），已拒绝保存`);
  }
  const buf = Buffer.from(raw, "base64");
  if (buf.length === 0) throw new Error("MCP 返回的图片数据为空");
  if (buf.length > maxBytes) throw new Error(`生成结果超过大小上限（>${maxBytes} 字节），已拒绝保存`);
  const sniffed = sniffImageMime(buf);
  if (!sniffed) throw new Error("MCP 返回的内联图片内容校验失败：魔数不是有效的 PNG/JPEG/WebP 图片");
  const ext = extFromContentType(sniffed, "png");
  await mkdir(dir, { recursive: true });
  const targetPath = join(dir, `${prefix}-${stamp()}-${randomUUID().slice(0, 8)}.${ext}`);
  const tmpPath = `${targetPath}.part-${randomUUID().slice(0, 8)}`;
  try {
    const fh = await open(tmpPath, "w");
    try { await writeAll(fh, buf); } finally { await fh.close().catch(() => {}); }
    await rename(tmpPath, targetPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
  return { path: targetPath, bytes: buf.length };
}

/**
 * 选上游生图工具：优先「文生图」语义（text_to_image / text2image / generate_image /
 * image_generation / synthesis），排除明显的图生图/编辑/放大类，避免把编辑工具当生图用。
 * 返回 { rawName, definition }；候选为空返回 undefined。
 */
function pickImageTool(candidates, defs, needReference) {
  const score = (item) => {
    const name = item.name.toLowerCase();
    let value = 0;
    if (/text[_-]?to[_-]?image|text2image|txt2img/.test(name)) value += 6;
    if (/generate|synthesis|create|draw|paint/.test(name)) value += 3;
    if (/image/.test(name)) value += 1;
    if (/edit|inpaint|outpaint|upscale|variation|repaint|image[_-]?to[_-]?image|img2img/.test(name)) value -= 5;
    if (needReference && /edit|image[_-]?to[_-]?image|img2img|repaint/.test(name)) value += 8;
    return value;
  };
  const ranked = candidates
    .map((item, index) => ({ item, definition: defs[index], value: score(item) }))
    .filter((row) => row.value > 0)
    .sort((a, b) => b.value - a.value);
  const best = ranked[0];
  return best ? { rawName: best.item.name, definition: best.definition } : undefined;
}

/**
 * 从 MCP 工具结果里取音频 URL（TTS 用）。与 extractMcpImages 同理：上游形状各家不同，
 * 同时扫 structuredContent 与 content 文本里的 URL。TTS（百炼 TextGenerateSpeech）返回
 * { result:"<wav URL>", request_id }，result 字段名各家不一，故按「值是 http(s) URL」收集，
 * 再优先挑带音频扩展名的；没有扩展名线索时取第一个 URL（上游通常只回一个音频地址）。
 */
function extractMcpAudio(value) {
  if (value?.isError === true) return [];
  const urls = [];
  const seen = new Set();
  const pushUrl = (raw) => {
    const text = String(raw ?? "").trim();
    if (!/^https?:\/\//i.test(text) || seen.has(text)) return;
    seen.add(text);
    urls.push(text);
  };
  const walk = (node, depth = 0) => {
    if (depth > 6 || node == null) return;
    if (typeof node === "string") {
      // 实测（2026-11-24）：宿主把 TTS 结果放在 content[].text 里，且是 JSON 字符串
      // （{"result":"http://…wav?…","request_id":…}），没有 structuredContent。
      // 先尝试按 JSON 解开再走对象分支；解不开就正则扫 URL。排除反斜杠：JSON 转义
      // 里 URL 以 \" 收尾，不排除会把尾部 \ 带进 URL。
      const trimmed = node.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        try { walk(JSON.parse(trimmed), depth + 1); return; } catch { /* 不是 JSON，落到正则 */ }
      }
      for (const hit of node.match(/https?:\/\/[^\s"'<>)\\]+/g) ?? []) pushUrl(hit);
      return;
    }
    if (Array.isArray(node)) { for (const item of node) walk(item, depth + 1); return; }
    if (typeof node !== "object") return;
    for (const item of Object.values(node)) walk(item, depth + 1);
  };
  walk(value?.structuredContent);
  walk(value?.content);
  // 带音频扩展名的优先（避免把同响应里的图片/其它 URL 当音频）；取第一个即可（一段语音）。
  const audioExt = /\.(wav|mp3|ogg|aac|flac|m4a)(\?|$)/i;
  const preferred = urls.find((u) => audioExt.test(u)) ?? urls[0];
  return preferred ? [preferred] : [];
}

/**
 * 选上游 TTS 工具：优先「语音合成」语义（tts / text_to_speech / speech_synthesis /
 * speech / voice / audio），排除明显的识别/转写类（asr / transcribe / recognition），
 * 避免把语音识别工具当合成用。返回 { rawName, definition }；候选为空返回 undefined。
 */
function pickTtsTool(candidates, defs) {
  const score = (item) => {
    const name = item.name.toLowerCase();
    let value = 0;
    if (/tts|text[_-]?to[_-]?speech|speech[_-]?synthesis|synthesi[sz]e/.test(name)) value += 6;
    if (/speech|voice|audio|sound/.test(name)) value += 2;
    if (/asr|transcri|recogni|speech[_-]?to[_-]?text|stt/.test(name)) value -= 8;
    return value;
  };
  const ranked = candidates
    .map((item, index) => ({ item, definition: defs[index], value: score(item) }))
    .filter((row) => row.value > 0)
    .sort((a, b) => b.value - a.value);
  const best = ranked[0];
  return best ? { rawName: best.item.name, definition: best.definition } : undefined;
}

/**
 * 注册 Token Plan 媒体生成工具（图片 + 视频 + 语音），消耗 Token Plan Credits。
 * budget：传入 HarnessBudget 时，图像生成按张计入「图像生成」权益额度（耗尽后拒绝调用）。
 * acceptProviders：除本插件 providerId 外，同样可见这些工具的 provider（如手工配的
 * qwentokenplan）——生成工具自己发 API 请求，不要求聊天经过本插件的 adapter。
 * 返回统一注销函数。
 */
export function registerMediaTools(ctx, options) {
  const {
    apiKeyEnv, bailianApiKeyEnv = "BAILIAN_PAYG_API_KEY", pluginName, origin,
    imageModels, videoModels, defaultImageModel, defaultVideoModel,
    providerId, acceptProviders = [], fetchImpl = globalThis.fetch, logger, budget,
  } = options;

  // 权益 MCP 通道（2026-11-23）：有百炼按量付费 Key 且服务连通、权益还有余额时，
  // 生图走 MCP —— 扣官方那 20 张权益，不花 Credits。否则回落模型 API（扣 Credits）。
  // mcp 缺省时行为与旧版完全一致。
  const mcp = options.mcp;
  const mcpReady = () => {
    try { return typeof mcp?.usesEquity === "function" && mcp.usesEquity("image_generation"); }
    catch { return false; }
  };

  // 站点自动判定可能在工具注册之后才出结果：给了 route 就读它的**当前值**，
  // 否则图片/视频工具会一直打着装配时那个旧地域（半切换）。不给 route 时行为不变。
  const route = options.route;
  const currentOrigin = () => (route ? route.origin : origin);
  // 站点判定门控：媒体工具自己发 API 请求，不经过 adapter.stream。
  // 观察-only（registerProvider=false，上游 0.4.0）时聊天完全不走本插件，
  // adapter 上那层门控一次都不会触发 —— 生图会成为第一个打到旧地域的请求，
  // 而跨站点 401 不在可重试码里，一次就是彻底失败。所以这里也要等判定。
  const awaitSite = typeof options.awaitSite === "function" ? options.awaitSite : null;

  const disposers = [];
  // 在途 MCP 权益预留额度（Q-H7）：优先共享 mcp 句柄上的预留表，与 tools.guard 统一口径。
  const localReserved = { image_generation: 0, tts: 0 };
  const getReserved = (key) => (typeof mcp?.reserved === "function" ? mcp.reserved(key) : (localReserved[key] ?? 0));
  const addReserved = (key, units) => {
    if (typeof mcp?.reserve === "function") mcp.reserve(key, units);
    else localReserved[key] = (localReserved[key] ?? 0) + units;
  };
  const dropReserved = (key, units) => {
    if (typeof mcp?.release === "function") mcp.release(key, units);
    else localReserved[key] = Math.max(0, (localReserved[key] ?? 0) - units);
  };
  const hasFreeCapacity = (key) => {
    const svc = budget?.serviceQuotaState?.(key);
    if (svc && Number.isFinite(svc.remaining) && svc.remaining > 0) return true;
    const eq = budget?.equityState?.(key);
    if (!eq || !Number.isFinite(eq.remaining)) return true;
    return eq.remaining > 0;
  };

  /**
   * 权益通道生图：调百炼 TextGenerateImage MCP，扣官方权益额度、不花 Credits。
   * 上游字段名按真实 schema 匹配；返回 { tool, urls, inline }。
   */
  const generateViaMcp = async ({ prompt, model, size, n, exec }) => {
    const { tool, value } = await mcp.callTool(
      "TextGenerateImage",
      exec,
      (candidates, defs) => pickImageTool(candidates, defs, false),
      (schema) => {
        const keys = schemaKeys(schema);
        const args = {};
        const promptKey = pickKey(keys, ["prompt", "text", "input", "description", "content"]);
        if (!promptKey) throw new Error("上游生图工具没有可识别的 prompt 字段");
        args[promptKey] = prompt;
        const modelKey = pickKey(keys, ["model", "model_id", "model_name"]);
        if (modelKey) args[modelKey] = model;
        const sizeKey = pickKey(keys, ["size", "resolution", "image_size"]);
        if (size && sizeKey) args[sizeKey] = size;
        const countKey = pickKey(keys, ["n", "count", "num_images", "image_count", "batch_size"]);
        if (n > 1 && countKey) args[countKey] = n;
        return args;
      },
    );
    if (value?.isError === true) {
      throw new Error(`MCP 生图返回错误（响应：${JSON.stringify(value).slice(0, 300)}）`);
    }
    const { urls, inline } = extractMcpImages(value);
    if (urls.length === 0 && inline.length === 0) {
      throw new Error(`MCP 生图没有返回图片（响应：${JSON.stringify(value).slice(0, 300)}）`);
    }
    // 与 TTS 一致：百炼 OSS 结果 URL 可能是 http://*.aliyuncs.com，统一用 new URL 升级 https://（清 :80）。
    const normalizedUrls = urls.map(upgradeAliyuncsHttps);
    return { tool, urls: normalizedUrls, inline };
  };

  /**
   * 落盘阶段独立于上游调用：**这里的失败不许回落模型 API**。
   * 图已经生成、权益已经扣掉，再走一遍付费通道等于同一张图收两次钱
   * （一次权益、一次 Credits），还会产出两份不一致的图。所以异常直接上抛。
   * URL 优先于 inline：两者同在时只落盘 URL，避免重复保存。
   */
  const saveMcpImages = async ({ urls, inline }, exec) => {
    const dir = await resolveWorkDir(ctx, exec);
    const paths = [];
    if (urls.length > 0) {
      for (const url of urls) {
        const saved = await download(fetchImpl, url, dir, "qwen-image-mcp", "png", exec.signal, IMAGE_MAX_BYTES, logger);
        paths.push(saved.path);
      }
    } else {
      for (const block of inline) {
        const saved = await saveInlineImage(dir, "qwen-image-mcp", block, IMAGE_MAX_BYTES);
        paths.push(saved.path);
      }
    }
    return { paths, dir };
  };

  const imageTool = {
    name: "qwen_generate_image",
    description: "生成或编辑图片，自动保存至工作目录并返回本地路径与签名 URL（优先走百炼 MCP 免费权益，不可用时回落模型 API）。",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "图片内容描述（中英文均可）" },
        referenceImage: { type: "string", description: "可选参考图本地路径（PNG/JPEG/WebP），用于图生图编辑" },
        model: { type: "string", enum: imageModels, description: `模型，默认 ${defaultImageModel}` },
        size: { type: "string", description: "宽*高，如 1024*1024、1328*1328；留空用默认" },
        n: { type: "integer", enum: [1, 2, 3, 4], description: "张数（1-4），默认 1" },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: "object",
        properties: {
          model: { type: "string" },
          paths: { type: "array", items: { type: "string" }, description: "已下载到工作目录的本地文件路径" },
          urls: { type: "array", items: { type: "string" }, description: "原始签名 URL（约 24h 过期）" },
          count: { type: "integer" },
        },
        required: ["model", "paths", "urls", "count"],
        additionalProperties: false,
      },
      render: (_args, value) => {
        const v = value ?? {};
        const lines = [`已生成 ${v.count ?? (v.paths ?? []).length} 张图片（${v.model ?? "image"}）：`];
        for (const [i, path] of (v.paths ?? []).entries()) lines.push(`${i + 1}. ${path}`);
        return [textBlock(lines.join("\n"))];
      },
    },
    timeoutMs: IMAGE_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (awaitSite) await awaitSite();
      const prompt = String(args?.prompt ?? "").trim();
      if (!prompt) throw new Error("prompt 不能为空");
      const model = imageModels.includes(args?.model) ? args.model : defaultImageModel;
      const size = typeof args?.size === "string" && /^\d+\*\d+$/.test(args.size.trim()) ? args.size.trim() : undefined;
      const n = Number.isInteger(args?.n) && args.n >= 1 && args.n <= 4 ? args.n : 1;
      const refPath = typeof args?.referenceImage === "string" ? args.referenceImage.trim() : "";
      // 参考图只有模型 API 那条路支持（MCP 上游收 URL，本地文件传不进去），
      // 所以带参考图时直接按模型通道处理，别在权益通道上白跑一趟。
      let useMcp = !refPath && mcpReady();
      // 权益额度预检**只在权益通道且预算启用时做**，且必须按本次请求的 n + 在途预留判（Q-H7）：
      // 若剩余免费额度 0 < freeCapacity < n，跳过 MCP 回落模型 API（消耗 Credits），不硬抛阻断用户；
      // 若 freeCapacity <= 0（如在途并发已占满最后一张），拒绝以避免并发穿透按量后付费。
      if (useMcp && budget && budget.enabled !== false) {
        const equity = budget.equityState?.("image_generation");
        const service = budget.serviceQuotaState?.("image_generation");
        const reservedImg = getReserved("image_generation");
        const rawCapacity = (service?.remaining ?? 0) + (equity?.remaining ?? 0);
        const freeCapacity = Math.max(0, rawCapacity - reservedImg);
        if ((equity || service) && freeCapacity < n) {
          if (freeCapacity > 0) {
            logger?.warn?.(
              `qwen_generate_image: 图像生成剩余免费额度（${freeCapacity} 张）不足本次请求的 ${n} 张，` +
              "跳过 MCP 权益通道并回落模型 API（本次消耗 Credits，不扣权益额度）",
            );
            useMcp = false;
          } else {
            const detail = service?.remaining > 0
              ? `（服务自带余 ${service.remaining} + 权益余 ${equity?.remaining ?? 0}${reservedImg > 0 ? `，在途预留 ${reservedImg}` : ""}）`
              : equity
                ? `（${equity.used}/${equity.quota}${equity.unit}${reservedImg > 0 ? `，在途预留 ${reservedImg}` : ""}）`
                : "";
            throw new Error(
              `图像生成权益额度不足：本次请求 ${n} 张，周期内仅剩 ${freeCapacity} 张${detail}，请把 n 调小或等周期重置后自动恢复`,
            );
          }
        }
      }
      if (useMcp) {

        // 权益通道：调百炼 TextGenerateImage MCP。上游工具名/字段名不写死，
        // 按宿主同步来的真实 schema 匹配（见 pickImageTool / pickKey）。
        // **只有上游调用失败才回落**模型 API（用户要的是「先吃免费额度，用完照样能画」）；
        // 落盘失败不回落 —— 图已生成、权益已扣，再走付费通道就是同一张图收两次钱。
        let produced = null;
        addReserved("image_generation", n);
        try {
          try {
            produced = await generateViaMcp({ prompt, model, size, n, exec });
          } catch (error) {
            if (exec?.signal?.aborted) throw error;
            logger?.warn?.(
              `qwen_generate_image: MCP 权益通道失败（${String(error?.message ?? error)}），` +
              "回落模型 API（本次消耗 Credits，不扣权益额度）",
            );
          }
          if (produced) {
            // 上游生成成功即扣权益（与下载成败无关），在下载前记账避免失败漏记；
            // urls 优先于 inline，两者同在时只计 urls 数量（不双倍扣账）。
            const generatedCount = produced.urls.length > 0 ? produced.urls.length : produced.inline.length;
            budget?.record?.("image_generation", Math.max(1, generatedCount));
            if (!hasFreeCapacity("image_generation")) {
              try { mcp?.refresh?.(); } catch { /* 刷新失败不影响已生成结果 */ }
            }
          }
        } finally {
          dropReserved("image_generation", n);
        }
        if (produced) {
          const { paths, dir } = await saveMcpImages(produced, exec);
          logger?.info?.(`qwen_generate_image[MCP权益]: ${produced.tool} ×${paths.length} → ${dir}`);
          return { model: `mcp:${produced.tool}`, paths, urls: produced.urls, count: paths.length };
        }
      }
      const key = await resolveApiKey(ctx, apiKeyEnv, pluginName);
      // qwen-image / wan2.7-image 系列**只能**走 DashScope 原生多模态端点
      //（/api/v1/services/aigc/multimodal-generation/generation）。
      // 2026-11-23 修复：旧实现把「无参考图」的纯文本生图发到 compatible-mode
      // chat/completions（OpenAI 形状 messages[].content=[{type:"text",text}]），
      // 但图像模型在该网关按原生形状校验，三个模型一律 400：
      //   "Input should be 'user': input.messages.0.role &
      //    Input should be a valid list: input.messages.0.content &
      //    Input should be a valid list: input.messages.1.content"
      //（网关把顶层 messages 当成 input.messages，且要求 content 是原生 part 列表）。
      // 图生图分支本就走原生端点（compatible-mode 还拒绝 image+text 混合 content，报
      // "Either 'text' or 'image' must be provided, but not both"）。
      // 统一两条分支到原生端点：input.messages[0].content = [{text:prompt}]（纯文本）
      // 或 [{image:url|base64}, {text:prompt}]（图生图）。原生端点纯文本生图已实测 200。
      const content = [{ text: prompt }];
      // prompt_extend：纯文本生图保留服务端默认（智能改写提升出图质量）；
      // 图生图关闭——编辑指令要逐字执行，不让改写丢掉「保持不变」约束。
      const parameters = { ...(size ? { size } : {}), ...(n > 1 ? { n } : {}) };
      if (refPath) {
        // 四道安全闸（扩展名白名单/工作目录收口/stat 前置/魔数定 mime），见 loadReferenceImage。
        const { buf: refBuf, mime } = await loadReferenceImage(ctx, exec, refPath);
        const dataUrl = `data:${mime};base64,${refBuf.toString("base64")}`;
        content.unshift({ image: dataUrl });
        parameters.prompt_extend = false;
      }
      const body = { model, input: { messages: [{ role: "user", content }] }, parameters };
      const json = await postJson(fetchImpl, `${currentOrigin()}/api/v1/services/aigc/multimodal-generation/generation`, key, body, {}, exec.signal);
      const urls = extractImageUrls(json).map(upgradeAliyuncsHttps);
      if (urls.length === 0) throw new Error(`模型 ${model} 没有返回图片（响应：${JSON.stringify(json).slice(0, 300)}）`);
      const dir = await resolveWorkDir(ctx, exec);
      const paths = [];
      for (const url of urls) {
        const saved = await download(fetchImpl, url, dir, "qwen-image", "png", exec.signal, IMAGE_MAX_BYTES, logger);
        paths.push(saved.path);
        // 模型 API 通道花的是 Credits，**不扣官方那 20 张权益**（sk-sp- Key 不参与
        // Harness 计量），所以这里不再记 image_generation —— 否则面板会把「没花掉的
        // 权益」显示成已用，正是本次要修的错位（2026-11-23）。权益记账只在 MCP 通道做。
      }
      logger?.info?.(`qwen_generate_image[模型API/Credits]: ${model} ×${paths.length} → ${dir}`);
      // 一次生成任务计一次模型调用（权益按张另计，见循环内 record）。
      budget?.recordRequest?.();
      return { model, paths, urls, count: paths.length };
    },
  };

  // TTS 权益就绪：与生图同理，有百炼按量付费 Key 且 TextGenerateSpeech 连通、权益还有余额时为真。
  const ttsReady = () => {
    try { return typeof mcp?.usesEquity === "function" && mcp.usesEquity("tts"); }
    catch { return false; }
  };

  /**
   * 权益通道 TTS：调百炼 TextGenerateSpeech MCP，扣官方语音合成权益（按字符计）、不花 Credits。
   * 上游字段名按真实 schema 匹配；返回 { tool, urls }。
   */
  const generateSpeechViaMcp = async ({ text, voice, exec }) => {
    const { tool, value } = await mcp.callTool(
      "TextGenerateSpeech",
      exec,
      (candidates, defs) => pickTtsTool(candidates, defs),
      (schema) => {
        const keys = schemaKeys(schema);
        const args = {};
        const textKey = pickKey(keys, ["text", "input", "content", "prompt", "sentence"]);
        if (!textKey) throw new Error("上游语音合成工具没有可识别的 text 字段");
        args[textKey] = text;
        if (voice) {
          const voiceKey = pickKey(keys, ["voice", "voice_name", "speaker", "timbre"]);
          if (voiceKey) args[voiceKey] = voice;
        }
        return args;
      },
    );
    if (value?.isError === true) {
      throw new Error(`MCP 语音合成返回错误（响应：${JSON.stringify(value).slice(0, 300)}）`);
    }
    const urls = extractMcpAudio(value);
    if (urls.length === 0) {
      throw new Error(`MCP 语音合成没有返回音频（响应：${JSON.stringify(value).slice(0, 300)}）`);
    }
    // 实测（2026-11-24）：百炼 TTS 返回的 OSS 结果 URL 是 http://。OSS 同域名支持
    // https 且签名与协议无关，统一走 upgradeAliyuncsHttps（含清除 :80）；
    // 其它域名的 http 仍交给 download 的 https 闸拒绝（fail-closed，不放宽）。
    const normalized = urls.map(upgradeAliyuncsHttps);
    return { tool, urls: normalized };
  };

  const speechTool = {
    name: "qwen_generate_speech",
    description: "语音合成（TTS）：将文本合成为音频并保存至工作目录（走百炼 MCP 语音权益通道）。",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "要合成的文本（中英文，≤20000 字符）" },
        voice: {
          type: "string",
          enum: ["电商直播男", "电商直播女", "温柔女声", "沉稳男声", "英文男声", "英文女生", "老年女声", "老年男声", "童声男", "童声女"],
          description: "音色，留空用默认",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: "object",
        properties: {
          model: { type: "string" },
          path: { type: "string", description: "已下载到工作目录的本地音频路径" },
          url: { type: "string", description: "原始签名 URL（约 24h 过期）" },
          voice: { type: "string" },
          characters: { type: "integer", description: "本次合成的字符数（权益按字符计）" },
        },
        required: ["model", "path", "url", "characters"],
        additionalProperties: false,
      },
      render: (_args, value) => {
        const v = value ?? {};
        return [textBlock(`已生成语音（${v.voice ?? "默认音色"}，${v.characters ?? 0} 字符）：\n${v.path ?? ""}`)];
      },
    },
    timeoutMs: TTS_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const text = String(args?.text ?? "").trim();
      if (!text) throw new Error("text 不能为空");
      if (text.length > 20_000) throw new Error(`text 过长（${text.length} 字符，上限 20000）`);
      const voice = typeof args?.voice === "string" && args.voice.trim() ? args.voice.trim() : undefined;
      if (!ttsReady()) {
        throw new Error(
          `语音合成权益通道未就绪：需配置百炼按量付费 Key（${bailianApiKeyEnv}）且 TextGenerateSpeech MCP 已连通、权益额度未耗尽。` +
          "语音合成没有模型 API 回落通道，请先在插件里配好按量付费 Key。",
        );
      }
      // 权益按字符计：预算启用时预检第一层+第二层合计剩余额度（扣除在途预留）是否够本次文本，不够直接拒绝。
      if (budget && budget.enabled !== false) {
        const equity = budget.equityState?.("tts");
        const service = budget.serviceQuotaState?.("tts");
        const reservedTts = getReserved("tts");
        const rawCapacity = (service?.remaining ?? 0) + (equity?.remaining ?? 0);
        const freeCapacity = Math.max(0, rawCapacity - reservedTts);
        if ((equity || service) && freeCapacity < text.length) {
          const detail = service?.remaining > 0
            ? `（服务自带余 ${service.remaining} + 权益余 ${equity?.remaining ?? 0}${reservedTts > 0 ? `，在途预留 ${reservedTts}` : ""}）`
            : equity
              ? `（${equity.used}/${equity.quota}${equity.unit}${reservedTts > 0 ? `，在途预留 ${reservedTts}` : ""}）`
              : "";
          throw new Error(
            `语音合成权益额度不足：本次 ${text.length} 字符，周期内仅剩 ${freeCapacity} 字符${detail}，请缩短文本或等周期重置后自动恢复`,
          );
        }
      }
      // 权益通道：调百炼 TextGenerateSpeech MCP。在途期间预留字符数，防并行穿透付费。
      // 落盘失败不回落（语音没有付费回落通道）——音频已生成、权益已扣，异常直接上抛。
      let produced;
      addReserved("tts", text.length);
      try {
        produced = await generateSpeechViaMcp({ text, voice, exec });
        // 上游在合成成功那一刻即扣字符（与下载成败无关），故记账放在下载之前；
        // callTool 直调 definition.execute 不经 tools.guard，须在此手动记一次，不会重复。
        budget?.record?.("tts", text.length);
        if (!hasFreeCapacity("tts")) {
          try { mcp?.refresh?.(); } catch { /* 刷新失败不影响已合成结果 */ }
        }
      } finally {
        dropReserved("tts", text.length);
      }
      const dir = await resolveWorkDir(ctx, exec);
      const saved = await download(fetchImpl, produced.urls[0], dir, "qwen-speech", "wav", exec.signal, TTS_MAX_BYTES, logger);
      logger?.info?.(`qwen_generate_speech[MCP权益]: ${produced.tool} ${text.length}字符 → ${saved.path}`);
      return { model: `mcp:${produced.tool}`, path: saved.path, url: produced.urls[0], ...(voice ? { voice } : {}), characters: text.length };
    },
  };

  const videoTool = {
    name: "qwen_generate_video",
    description: "生成短视频（异步，约 2-6 分钟），完成后自动保存 mp4 至工作目录并返回本地路径。",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "视频画面与镜头运动描述" },
        model: { type: "string", enum: videoModels, description: `模型，默认 ${defaultVideoModel}` },
        size: { type: "string", description: "分辨率 宽*高（如 832*480、480*832），留空用默认" },
        duration: { type: "integer", description: "时长（秒，3-15），默认 5" },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: "object",
        properties: {
          model: { type: "string" },
          path: { type: "string", description: "已下载到工作目录的本地 mp4 路径" },
          url: { type: "string", description: "原始签名 URL（约 24h 过期）" },
          taskId: { type: "string" },
          seconds: { type: "number", description: "视频时长（秒）" },
        },
        required: ["model", "path", "url", "taskId"],
        additionalProperties: false,
      },
      render: (_args, value) => {
        const v = value ?? {};
        return [textBlock(`已生成视频（${v.model ?? "video"}${v.seconds ? `，${v.seconds}s` : ""}）：\n${v.path ?? ""}`)];
      },
    },
    timeoutMs: VIDEO_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (awaitSite) await awaitSite();
      const prompt = String(args?.prompt ?? "").trim();
      if (!prompt) throw new Error("prompt 不能为空");
      const model = videoModels.includes(args?.model) ? args.model : defaultVideoModel;
      const size = typeof args?.size === "string" && /^\d+\*\d+$/.test(args.size.trim()) ? args.size.trim() : undefined;
      // duration：Token Plan 端 wan3.0-video 支持 3-15 秒（默认 5）。非法值静默忽略，回退服务端默认。
      const duration = Number.isInteger(Number(args?.duration)) && Number(args.duration) >= 3 && Number(args.duration) <= 15
        ? Number(args.duration) : undefined;
      const key = await resolveApiKey(ctx, apiKeyEnv, pluginName);
      const submit = await postJson(
        fetchImpl,
        `${currentOrigin()}/api/v1/services/aigc/video-generation/video-synthesis`,
        key,
        { model, input: { prompt }, ...(size || duration ? { parameters: { ...(size ? { size } : {}), ...(duration ? { duration } : {}) } } : {}) },
        { "X-DashScope-Async": "enable" },
        exec.signal,
      );
      const taskId = submit?.output?.task_id;
      if (!taskId) throw new Error(`视频任务提交失败（响应：${JSON.stringify(submit).slice(0, 300)}）`);
      logger?.info?.(`qwen_generate_video: 任务 ${taskId} 已提交，开始轮询`);

      const deadline = Date.now() + VIDEO_TIMEOUT_MS - 30_000;
      let status = String(submit?.output?.task_status ?? "PENDING");
      let task = submit;
      let consecutiveTransientErrors = 0;
      const MAX_CONSECUTIVE_POLL_ERRORS = 5;
      const startedAt = Date.now();
      exec?.onProgress?.({ type: "text", text: `视频任务 ${taskId} 已提交（${status}），等待生成…` });
      while (status !== "SUCCEEDED") {
        if (exec.signal?.aborted) throw new Error("视频生成已取消");
        if (Date.now() > deadline) throw new Error(`视频任务 ${taskId} 超过 ${Math.round(VIDEO_TIMEOUT_MS / 60000)} 分钟仍未完成（最后状态 ${status}），可稍后用任务 id 查询`);
        const sleepMs = Math.min(POLL_INTERVAL_MS, Math.max(0, deadline - Date.now()));
        if (sleepMs > 0) await sleep(sleepMs, exec.signal);
        let response;
        const pollTimeoutMs = Math.max(1_000, Math.min(30_000, deadline - Date.now()));
        const pollSignal = exec.signal
          ? AbortSignal.any([exec.signal, AbortSignal.timeout(pollTimeoutMs)])
          : AbortSignal.timeout(pollTimeoutMs);
        try {
          response = await fetchImpl(`${currentOrigin()}/api/v1/tasks/${encodeURIComponent(taskId)}`, {
            headers: { ...attributionHeaders(), Authorization: `Bearer ${key}` },
            signal: pollSignal,
          });
        } catch (error) {
          if (exec.signal?.aborted) throw new Error("视频生成已取消", { cause: error });
          consecutiveTransientErrors += 1;
          if (consecutiveTransientErrors < MAX_CONSECUTIVE_POLL_ERRORS && Date.now() < deadline) continue;
          throw new Error(`查询视频任务网络失败（任务 ${taskId}）：${error instanceof Error ? error.message : String(error)}`, { cause: error });
        }
        task = await response.json().catch(() => ({}));
        if (!response.ok) {
          const isTransient = response.status === 408 || response.status === 429 || response.status >= 500;
          if (isTransient) {
            consecutiveTransientErrors += 1;
            if (consecutiveTransientErrors < MAX_CONSECUTIVE_POLL_ERRORS && Date.now() < deadline) {
              logger?.warn?.(`qwen_generate_video: 轮询任务 ${taskId} 遇瞬时 HTTP ${response.status}（第 ${consecutiveTransientErrors}/${MAX_CONSECUTIVE_POLL_ERRORS} 次），继续重试`);
              continue;
            }
          }
          // 2026-11-18 修复缺陷 E：旧实现这里只报笼统 HTTP 状态，把已解析出的上游
          // output.message/code 直接丢掉（如「内容审核未通过」），用户无从排障。
          // 保留上游具体错误；body 不可解析时退回既有「HTTP 状态」文案。
          const upstream = task?.output?.message ?? task?.output?.code ?? task?.message ?? task?.code;
          throw new Error(upstream
            ? `查询视频任务失败：HTTP ${response.status}：${upstream}（任务 ${taskId}）`
            : `查询视频任务失败：HTTP ${response.status}（任务 ${taskId}）`);
        }
        consecutiveTransientErrors = 0;
        status = String(task?.output?.task_status ?? status);
        if (status === "FAILED" || status === "CANCELED" || status === "UNKNOWN") {
          throw new Error(`视频任务 ${taskId} ${status}：${task?.output?.message ?? task?.output?.code ?? "无错误信息"}`);
        }
        const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
        exec?.onProgress?.({ type: "text", text: `视频生成中… 状态：${status}（已等待 ${elapsedSec}s）` });
      }
      const rawVideoUrl = task?.output?.video_url;
      if (!rawVideoUrl) throw new Error(`任务 ${taskId} 成功但没有 video_url（响应：${JSON.stringify(task).slice(0, 300)}）`);
      const videoUrl = upgradeAliyuncsHttps(rawVideoUrl);
      const dir = await resolveWorkDir(ctx, exec);
      // 视频走的也是上游给的 video_url，同样按 200MB 上限约束。
      const saved = await download(fetchImpl, videoUrl, dir, "qwen-video", "mp4", exec.signal, VIDEO_MAX_BYTES, logger);
      const seconds = Number(task?.usage?.duration ?? task?.usage?.output_video_duration);
      logger?.info?.(`qwen_generate_video: ${taskId} → ${saved.path}`);
      // 视频无独立权益实例（按 Credits 计），只计一次模型调用。
      budget?.recordRequest?.();
      return { model, path: saved.path, url: videoUrl, taskId, ...(Number.isFinite(seconds) ? { seconds } : {}) };
    },
  };

  // 按 provider 隔离：媒体生成工具在「选中本插件或观察名单内 provider（如手工
  // qwentokenplan）的模型」时出现；用 DSH 自带模型或另一个插件（ark）的模型时
  // 它们不可见，互不影响。名单为空且未指定 providerId 时退回全局注册，保持向后兼容。
  // DSH 0.3+ 移除 tools.register 的第二参数 options.when，改用 tools.include(registry)
  // 按 viewing scope（Agent）实时读取 scope.model.current()?.provider 门控；
  // 旧版宿主/无 include 替身回落到 tools.register(tool, { when })。
  const accepted = new Set([providerId, ...(Array.isArray(acceptProviders) ? acceptProviders : [])]
    .map((p) => String(p ?? "")).filter(Boolean));
  const allTools = [imageTool, speechTool, videoTool];
  // 语音合成没有模型 API 回落通道：当接入了 mcp 且 TTS 权益通道不可用时，在真实会话 scope 下
  // 隐藏 qwen_generate_speech（省掉死工具 schema Token）；无 scope（目录查询）与未传 mcp 时保持全量列出。
  const speechAvailable = () => !mcp || ttsReady();
  const visibleToolsFor = (scope) => {
    if (scope === undefined) return [...allTools];
    return speechAvailable() ? [...allTools] : [imageTool, videoTool];
  };
  if (accepted.size > 0 && typeof ctx.tools?.include === "function") {
    const byName = new Map(allTools.map((t) => [t.name, t]));
    const admits = (scope) => {
      if (scope === undefined) return true;
      const active = scope?.model?.current?.()?.provider ?? scope?.modelSelection?.provider;
      return accepted.has(active);
    };
    const registry = {
      get: (toolName, scope) => {
        if (!admits(scope)) return undefined;
        if (scope !== undefined && toolName === speechTool.name && !speechAvailable()) return undefined;
        return byName.get(toolName);
      },
      getAll: (scope) => (admits(scope) ? visibleToolsFor(scope) : []),
    };
    disposers.push(ctx.tools.include(registry));
  } else {
    const gated = accepted.size
      ? { when: (context) => accepted.has(context?.modelSelection?.provider) }
      : {};
    disposers.push(ctx.tools.register(imageTool, gated));
    disposers.push(ctx.tools.register(speechTool, gated));
    disposers.push(ctx.tools.register(videoTool, gated));
  }
  return () => { for (const dispose of disposers) { try { dispose?.(); } catch { /* best effort */ } } };
}

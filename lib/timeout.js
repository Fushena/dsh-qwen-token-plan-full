/**
 * 请求超时与错误码归类（qwen-token-plan-full）。
 *
 * 背景（2026-11-09 实测教训）：插件原先的 fetch 只透传 `options.signal`，没有任何超时
 * 保护，于是网络抖动时只能等 undici 的默认 headersTimeout/bodyTimeout —— 两者默认都是
 * 300 秒（`undici/lib/dispatcher/client.js` 的 `300e3`）。用户看到的就是「突然卡了 5
 * 分钟然后报 fetch failed」。
 *
 * 更要紧的是错误码：原先抛 `NETWORK`，而 DSH 的 `DEFAULT_RETRYABLE_CODES` 只有
 * EMPTY_RESPONSE / RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT —— **没有 NETWORK**。
 * 于是网络类失败一次就终结本轮，llm-retry 根本不会介入。
 *
 * 因此这里：
 * 1) 给请求套一个显式超时，不再依赖 undici 的 300 秒兜底；
 * 2) 把网络类失败归到 `TRANSPORT`（可重试），超时归到 `TIMEOUT`（也可重试），
 *    这样抖动会触发自动重试，而不是干等之后彻底失败；
 * 3) 用户主动取消仍报 `ABORTED`，绝不被重试。
 *
 * 超时范围（2026-11-13 已扩到整流，此段注释同步更新）：deadline 覆盖 **fetch + 整个 SSE
 * 读取循环**，`dispose()` 在 adapter.js 包住整个流的最外层 finally。因为 fetch() 拿到响应头
 * 就 resolve，真正的数据还在后面一点点流；只覆盖头阶段的话，body 卡住时仍会退回 undici
 * 的 300 秒兜底 —— 那正是本插件要修的场景。
 *
 * 所以它是**空闲超时**而非总时长：adapter 在 for await 的每个 chunk 处调 `touch()` 重装计时，
 * 长流式回答只要在持续出字节就不会被掐断；heartbeat 类事件也 touch（内置工具执行期间只有
 * 这类事件，静默吞掉会让健康请求被 TIMEOUT 误杀，2026-11-13 探针实锤）。
 * 反过来，**新增调用点若忘了 touch()，长回答会在阈值处被误杀** —— 这是本模块最容易踩的坑。
 */

/** 默认单次请求超时：够等慢响应，又不至于让你盯着屏幕干等。 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

/**
 * 组合「外部取消信号」与「本次请求超时」。
 *
 * 返回的 abort 函数是幂等的：无论超时先到还是用户先取消，都能安全调用。
 *
 * @param external - 上游传入的取消信号（用户取消 / 回合中止）。
 * @param timeoutMs - 单次请求超时毫秒数；非正数表示不设超时。
 * @returns {{signal: AbortSignal, timedOut: () => boolean, dispose: () => void}}
 */
const MAX_TIMEOUT_MS = 2_147_483_647;
const monotonicNow = () => (typeof performance?.now === "function" ? performance.now() : Date.now());

export function requestDeadline(external, timeoutMs) {
  const controller = new AbortController();
  const signals = [controller.signal];
  if (external) signals.push(external);
  const signal = AbortSignal.any ? AbortSignal.any(signals) : controller.signal;
  let timer;
  let timerFired = false;
  let disposed = false;
  const rawMs = Number(timeoutMs);
  const ms = Number.isFinite(rawMs) && rawMs > 0 ? Math.min(rawMs, MAX_TIMEOUT_MS) : 0;
  let lastActivityAt = monotonicNow();

  // 单定时器去抖：touch() 只刷新时间戳，避免流式每 chunk 都 clearTimeout/setTimeout。
  const schedule = (delay) => {
    if (disposed || timerFired || external?.aborted || ms <= 0) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (disposed || timerFired || external?.aborted) return;
      const remaining = lastActivityAt + ms - monotonicNow();
      if (remaining > 0) {
        schedule(remaining);
        return;
      }
      timerFired = true;
      controller.abort(new Error("request timeout"));
    }, Math.max(1, Math.min(delay, MAX_TIMEOUT_MS)));
    if (typeof timer?.unref === "function") timer.unref();
  };
  schedule(ms);
  return {
    signal,
    timedOut: () => timerFired,
    /** 有进展（收到数据/chunk）时更新活跃时间。 */
    touch: () => {
      if (disposed || timerFired || external?.aborted || ms <= 0) return;
      lastActivityAt = monotonicNow();
      if (!timer) schedule(ms);
    },
    dispose: () => {
      disposed = true;
      if (timer) { clearTimeout(timer); timer = undefined; }
    },
  };
}

/**
 * 把 fetch 抛出的异常归类成 DSH 的失败码。
 *
 * @param error - fetch 抛出的原始错误。
 * @param context.externalAborted - 是否因用户/回合取消而中止。
 * @param context.timedOut - 是否因本次请求超时而中止。
 * @param context.timeoutMs - 生效的空闲阈值；超时时写进文案，用户才知道该调哪个旋钮。
 * @returns {{code: string, message: string}} message 为原始错误摘要，供日志排查。
 */
export function classifyFetchError(error, { externalAborted = false, timedOut = false, timeoutMs } = {}) {
  if (externalAborted) return { code: "ABORTED", message: "请求已取消", cause: error };
  const raw = error instanceof Error ? error.message : String(error);
  const cause = error?.cause;
  const detail = cause
    ? `${raw}（${cause.code ?? cause.message ?? String(cause)}）`
    : raw;
  if (timedOut) {
    // 与流内超时文案保持一致（都报出阈值）：只报 "request timeout" 时用户无从判断
    // 到底是自己配的 requestTimeoutMs 生效了，还是撞上了 undici 的 300s 兜底。
    const window = Number.isFinite(timeoutMs) && timeoutMs > 0 ? `等待响应超过 ${timeoutMs}ms 没有新数据` : detail;
    return { code: "TIMEOUT", message: `请求超时：${window}`, cause: error };
  }
  // undici 的连接类失败都以 TypeError('fetch failed') + cause 呈现；
  // 归到 TRANSPORT 才能进入 DSH 的自动重试链路。
  return { code: "TRANSPORT", message: `网络连接失败：${detail}`, cause: error };
}

const STAGES = { register: "注册设备", series: "获取剧集", streams: "获取视频信息", download: "下载视频" };
const MAX_AUTO_RETRY_WAIT_MS = 30000;
const MAX_DATE_TIME = 8640000000000000;

export function safeRetryAt(delay, now = Date.now()) {
  return Number.isFinite(delay) && delay >= 0 && delay <= MAX_DATE_TIME - now ? now + delay : null;
}

export class DownloadError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "DownloadError";
    Object.assign(this, details);
  }
}

export function redactError(value) {
  return String(value || "未知错误")
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[地址已省略]")
    .replace(/(?:device_id|install_id|iid|cdid|token|signature|spade_a|x-argus|x-ladon)\s*[=:]\s*[^\s,;}]+/gi, "[敏感参数已省略]")
    .slice(0, 500);
}

export function parseRetryAfter(value, now = Date.now()) {
  if (!value) return 0;
  if (/^\s*\d+(?:\.\d+)?\s*$/.test(value)) {
    const ms = Number(value) * 1000;
    return safeRetryAt(ms, now) === null ? null : ms;
  }
  const date = Date.parse(value);
  // A nonempty but unrepresentable/invalid server deadline must not turn into
  // a short timer and accidentally send another request ahead of that deadline.
  return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

export function abortableDelay(ms, signal) {
  signal?.throwIfAborted();
  if (!Number.isFinite(ms) || ms < 0 || ms > 2147483647) throw new RangeError("重试等待时间超出安全计时范围");
  return new Promise((resolve, reject) => {
    const aborted = () => { clearTimeout(timer); signal?.removeEventListener("abort", aborted); reject(signal.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", aborted); resolve(); }, ms);
    signal?.addEventListener("abort", aborted, { once: true });
  });
}

// Retry one request, including reading its body. A media transport failure may
// use the API-provided backup once, within the same attempt/wait budgets. Never
// recreate a device or change a host in response to an HTTP refusal.
export async function requestWithRetry(url, options, {
  stage, timeoutMs, read = "json", attempts = 3, backupUrl,
  fetchImpl = globalThis.fetch, wait = abortableDelay,
} = {}) {
  const label = STAGES[stage] || "请求";
  const callerSignal = options?.signal;
  attempts = Math.min(3, Math.max(1, Math.floor(Number(attempts) || 3)));
  let waited = 0;
  let requestUrl = url, backupAvailable = false;
  if (stage === "download" && typeof backupUrl === "string" && backupUrl !== url) {
    try { backupAvailable = ["http:", "https:"].includes(new URL(backupUrl).protocol); } catch {}
  }
  for (let attempt = 1; attempt <= attempts; attempt++) {
    callerSignal?.throwIfAborted();
    try {
      const timeout = AbortSignal.timeout(timeoutMs || 30000);
      const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
      const response = await fetchImpl(requestUrl, { ...options, signal });
      if (!response.ok) {
        backupAvailable = false;
        const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
        await response.body?.cancel().catch(() => {});
        throw new DownloadError(`${label}失败：HTTP ${response.status}`, {
          stage, httpStatus: response.status, code: "HTTP_ERROR", retryAfterMs,
          retryAt: retryAfterMs === null ? null : retryAfterMs > 0 ? safeRetryAt(retryAfterMs) : null,
          retryAfterUnbounded: retryAfterMs === null,
          retryable: response.status === 429 || response.status >= 500,
        });
      }
      let value;
      if (read === "buffer") value = Buffer.from(await response.arrayBuffer());
      else {
        const text = await response.text();
        if (!text.trim()) throw new DownloadError(`${label}失败：服务器返回空响应`, { stage, code: "EMPTY_RESPONSE", retryable: false });
        if (read === "text") value = text;
        else {
          try { value = JSON.parse(text); }
          catch { throw new DownloadError(`${label}失败：服务器响应格式无效`, { stage, code: "INVALID_RESPONSE", retryable: false }); }
        }
      }
      return { value, response, attempts: attempt, usedBackup: requestUrl !== url };
    } catch (cause) {
      callerSignal?.throwIfAborted();
      const transient = cause?.name === "TimeoutError" || cause instanceof TypeError ||
        /^(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|UND_ERR_)/.test(String(cause?.cause?.code || cause?.code || ""));
      const error = cause instanceof DownloadError ? cause : new DownloadError(
        `${label}失败：${cause?.name === "TimeoutError" ? "请求超时" : transient ? "网络连接失败" : redactError(cause?.message || cause)}`,
        { stage, code: cause?.cause?.code || cause?.code || cause?.name || "REQUEST_FAILED", retryable: transient },
      );
      error.attempts = attempt;
      const networkCode = String(cause?.cause?.code || cause?.code || "");
      const connectionFailure = cause?.name === "TimeoutError" ||
        /^(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_SOCKET)$/.test(networkCode) ||
        (cause instanceof TypeError && !networkCode && /^(?:fetch failed|terminated|network error)/i.test(cause.message));
      const delay = error.retryAfterUnbounded ? null : Math.max(error.retryAfterMs || 0, 1000 * 2 ** (attempt - 1));
      if (error.retryable && (delay === null || delay > MAX_AUTO_RETRY_WAIT_MS - waited)) {
        error.retryAt = delay === null ? null : safeRetryAt(delay);
        error.message += delay === null
          ? "；服务器要求的等待期限无法计算，已停止自动重试，请稍后重试"
          : `；需等待至少 ${Math.ceil(delay / 1000)} 秒，超出自动等待预算，已停止自动重试`;
        error.autoRetryStopped = true;
        throw error;
      }
      if (!error.retryable || attempt === attempts) throw error;
      if (backupAvailable && connectionFailure && !(cause instanceof DownloadError)) {
        requestUrl = backupUrl;
        backupAvailable = false;
      }
      await wait(delay, callerSignal);
      waited += delay;
    }
  }
}

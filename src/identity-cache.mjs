import fs from "node:fs";
import path from "node:path";
import { safeRetryAt } from "./request-utils.mjs";

const DAY = 24 * 60 * 60 * 1000;
export function createIdentityStore({ cacheFile, legacyFiles = [], register, now = Date.now, ttl = DAY }) {
  let cached = null, flight = null, rejected = null;
  const valid = id => id && /^\d{1,30}$/.test(id.device_id) && /[1-9]/.test(id.device_id) &&
    /^\d{1,30}$/.test(id.iid) && /[1-9]/.test(id.iid) && typeof id.cdid === "string" && id.cdid.length > 0 &&
    Number.isFinite(id.at) && now() - id.at < ttl && id.at <= now() + 60000;
  const identityOnly = id => ({ device_id: String(id.device_id), iid: String(id.iid), cdid: id.cdid });
  function save(id) {
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(cacheFile + ".tmp", JSON.stringify(id));
      fs.renameSync(cacheFile + ".tmp", cacheFile);
    } catch { /* Keep a valid in-memory identity if the cache cannot be written. */ }
  }
  function load() {
    if (valid(cached)) return cached;
    cached = null;
    for (const file of [cacheFile, ...legacyFiles]) {
      try {
        const id = JSON.parse(fs.readFileSync(file, "utf8"));
        if (valid(id)) {
          cached = { ...identityOnly(id), at: id.at };
          if (file !== cacheFile) save(cached);
          return cached;
        }
      } catch {}
    }
    return null;
  }
  function get({ signal } = {}) {
    signal?.throwIfAborted();
    const id = load();
    if (id) return Promise.resolve(identityOnly(id));
    if (rejected && (rejected.unbounded || rejected.until > now())) {
      const remaining = rejected.unbounded ? null : rejected.until - now();
      const suffix = remaining === null ? "（服务等待期限无法计算，暂不再次注册）" : `（${Math.ceil(remaining / 1000)} 秒后可重试）`;
      const error = Object.assign(new Error(rejected.error.message + suffix), rejected.error);
      error.retryAfterMs = remaining;
      error.retryAt = rejected.until;
      return Promise.reject(error);
    }
    if (!flight || flight.controller.signal.aborted) {
      const current = { controller: new AbortController(), waiters: new Set(), promise: null };
      flight = current;
      current.promise = Promise.resolve().then(() => register({ signal: current.controller.signal }))
        .then(value => {
          current.controller.signal.throwIfAborted();
          const entry = { ...identityOnly(value), at: now() };
          if (!valid(entry)) throw new Error("注册设备未返回有效身份");
          cached = entry; rejected = null; save(entry);
          return identityOnly(entry);
        }).catch(error => {
          if (error.code === "REGISTRATION_REJECTED" || error.httpStatus === 429) {
            const delay = Math.max(error.retryAfterMs || 0, error.code === "REGISTRATION_REJECTED" ? 300000 : 30000);
            const until = error.retryAfterUnbounded ? null : safeRetryAt(delay, now());
            rejected = { error, until, unbounded: until === null };
            error.retryAt = until;
            error.retryAfterMs = until === null ? null : delay;
          }
          throw error;
        }).finally(() => { if (flight === current) flight = null; });
    }
    const current = flight;
    return new Promise((resolve, reject) => {
      const waiter = {};
      current.waiters.add(waiter);
      let settled = false;
      function finish(fn, value) {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", aborted);
        current.waiters.delete(waiter);
        fn(value);
      }
      function aborted() {
        finish(reject, signal.reason);
        if (current.waiters.size === 0) current.controller.abort();
      }
      signal?.addEventListener("abort", aborted, { once: true });
      current.promise.then(value => finish(resolve, value), error => finish(reject, error));
      if (signal?.aborted) aborted();
    });
  }
  return { get };
}

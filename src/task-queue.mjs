import fs from "node:fs";
import path from "node:path";
import { safeTitle } from "./app-paths.mjs";
import { redactError } from "./request-utils.mjs";

export function completeFile(file) {
  try { const stat = fs.statSync(file); return stat.isFile() && stat.size > 100000; }
  catch { return false; }
}

export function createTaskQueue({ downloadOne, outRoot, getSettings, broadcast = () => {}, recordFailure = () => {} }) {
  const tasks = new Map(), queue = [];
  let seq = 0, running = 0;
  const limit = () => Math.max(1, Math.min(4, Number(getSettings().concurrency) || 2));
  const snap = t => t && ({
    id: t.id, sid: t.sid, title: t.title, total: t.total, done: t.done, failed: t.failed,
    bytes: t.bytes, status: t.status, dir: t.dir, quality: t.quality,
    paused: t.paused, current: [...t.active.values()].map(v => v.ep.idx).join("、"),
    failures: [...t.failures.values()].map(v => v.details).sort((a, b) => a.idx - b.idx),
  });
  function update(t) {
    if (t.status !== "cancelled" && t.done + t.failed === t.total) {
      t.status = t.failed ? "failed" : "completed";
      t.paused = false;
    }
    broadcast("progress", snap(t));
  }
  async function run(job) {
    const t = tasks.get(job.taskId), { ep } = job;
    const controller = new AbortController();
    t.active.set(ep.idx, { controller, ep });
    running++;
    try {
      const dest = path.join(t.dir, String(ep.idx).padStart(3, "0") + ".mp4");
      if (completeFile(dest)) {
        t.done++; t.bytes += fs.statSync(dest).size;
        broadcast("ep", { taskId: t.id, sid: t.sid, idx: ep.idx, ok: true, skip: true });
      } else {
        broadcast("current", { taskId: t.id, idx: ep.idx });
        const r = await downloadOne(ep.vid, dest, { prefer: t.quality, signal: controller.signal });
        if (t.status !== "cancelled") {
          t.done++; t.bytes += r.size;
          broadcast("ep", { taskId: t.id, sid: t.sid, idx: ep.idx, ok: true, def: r.def, size: r.size, w: r.w, h: r.h });
        }
      }
    } catch (e) {
      if (t.status !== "cancelled") {
        t.failed++;
        const details = {
          idx: ep.idx, message: redactError(e.message || e), stage: e.stage || "unknown",
          attempts: Number(e.attempts) || 1, code: String(e.code || ""),
          ...(e.httpStatus ? { httpStatus: e.httpStatus } : {}),
          ...(e.retryAt ? { retryAt: e.retryAt } : {}),
        };
        t.failures.set(ep.idx, { ep, details });
        try { recordFailure({ taskId: t.id, sid: t.sid, title: t.title, ...details }); }
        catch (logError) { console.error("保存下载错误日志失败：" + redactError(logError.message)); }
        broadcast("ep", { taskId: t.id, sid: t.sid, idx: ep.idx, ok: false, error: details.message, ...details });
      }
    } finally {
      t.active.delete(ep.idx);
      running--;
      update(t);
      queueMicrotask(pump);
    }
  }
  function pump() {
    while (running < limit()) {
      const i = queue.findIndex(job => {
        const t = tasks.get(job.taskId);
        return t && !t.paused && t.status === "running";
      });
      if (i < 0) break;
      const [job] = queue.splice(i, 1);
      void run(job);
    }
  }
  function create({ title, episodes, quality, sid }) {
    const seen = new Set();
    episodes = episodes.filter(ep => {
      if (!Number.isInteger(Number(ep.idx)) || Number(ep.idx) <= 0 || !ep.vid || seen.has(Number(ep.idx))) return false;
      seen.add(Number(ep.idx)); return true;
    }).map(ep => ({ idx: Number(ep.idx), vid: String(ep.vid) }));
    if (!episodes.length) throw new Error("没有有效集数");
    const dir = path.join(outRoot(), safeTitle(title));
    fs.mkdirSync(dir, { recursive: true });
    const t = {
      id: `t${++seq}`, sid: String(sid), title, total: episodes.length,
      done: 0, failed: 0, bytes: 0, status: "running", dir,
      quality: quality || getSettings().quality || "1080p", paused: false,
      active: new Map(), failures: new Map(), createdAt: Date.now(),
    };
    tasks.set(t.id, t);
    episodes.forEach(ep => queue.push({ taskId: t.id, ep }));
    broadcast("task", snap(t));
    pump();
    return t;
  }
  function act(id, action) {
    const t = tasks.get(id);
    if (!t || ["cancelled", "completed", "failed"].includes(t.status)) return;
    if (action === "pause") { t.paused = true; t.status = "paused"; }
    if (action === "resume") { t.paused = false; t.status = "running"; }
    if (action === "cancel") {
      t.paused = false; t.status = "cancelled";
      for (let i = queue.length - 1; i >= 0; i--) if (queue[i].taskId === id) queue.splice(i, 1);
      for (const { controller } of t.active.values()) controller.abort();
    }
    broadcast("task", snap(t));
    pump();
  }
  function shutdown() { for (const t of tasks.values()) act(t.id, "cancel"); }
  function retry(id) {
    const t = tasks.get(id);
    if (!t || t.status !== "failed" || t.active.size || !t.failures.size) return null;
    const episodes = [...t.failures.values()].map(v => v.ep);
    t.failures.clear(); t.failed = 0; t.status = "running"; t.paused = false;
    episodes.forEach(ep => queue.push({ taskId: t.id, ep }));
    broadcast("task", snap(t));
    pump();
    return t;
  }
  return { tasks, snap, create, act, pump, shutdown, retry };
}

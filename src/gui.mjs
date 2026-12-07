// gui.mjs —— 单集版下载器的图形界面后端
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { BASE_DIR, DATA_DIR, safeTitle } from "./app-paths.mjs";
import { createTaskQueue, completeFile } from "./task-queue.mjs";
import { URL } from "node:url";
import { execFile } from "node:child_process";
import { getEpisodeList, downloadOne } from "./hgdl.mjs";

const PORT = Number(process.env.PORT ?? 7790);

// ---------- 设置 ----------
const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");
const DEFAULT_SETTINGS = {
  savePath: process.env.HG_DEFAULT_SAVE_DIR || path.join(DATA_DIR, "downloads"),
  quality: "1080p",
  concurrency: 2,
};

function loadSettings() {
  try {
    const j = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
    return { ...DEFAULT_SETTINGS, ...j };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}
function saveSettings(s) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temp = SETTINGS_FILE + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(s, null, 2), "utf8");
  fs.renameSync(temp, SETTINGS_FILE);
}
let settings = loadSettings();

function outRoot(source = settings) {
  const p = source.savePath || DEFAULT_SETTINGS.savePath;
  const abs = path.isAbsolute(p) ? p : path.join(DATA_DIR, p);
  fs.mkdirSync(abs, { recursive: true });
  return path.resolve(abs);
}

const sseClients = new Set();
function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of sseClients) { try { c.write(msg); } catch { sseClients.delete(c); } }
}

// ---------- 系统文件夹选择框 ----------
function pickFolder(currentPath) {
  return new Promise((resolve) => {
    const escaped = String(currentPath || "").replace(/'/g, "''");
    const ps = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms | Out-Null
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = '选择视频保存位置'
$dlg.ShowNewFolderButton = $true
if ('${escaped}' -ne '' -and (Test-Path '${escaped}')) { $dlg.SelectedPath = '${escaped}' }
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.WindowState = 'Minimized'
$owner.ShowInTaskbar = $false
$owner.Show()
$r = $dlg.ShowDialog($owner)
$owner.Close()
if ($r -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }
`.trim();

    execFile(
      "powershell.exe",
      ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-Command", ps],
      { timeout: 180000, windowsHide: true, encoding: "utf8" },
      (err, stdout) => {
        if (err) return resolve({ ok: false, error: String(err.message || err) });
        const p = String(stdout || "").trim().split(/\r?\n/).pop().trim();
        if (!p) return resolve({ ok: false, canceled: true });
        resolve({ ok: true, path: p });
      }
    );
  });
}

// ---------- 搜索 ----------
async function findByName(name) {
  const pool = new Map();
  try {
    const { searchLocal } = await import("./indexer.mjs");
    const local = searchLocal(name, { limit: 80 });
    for (const v of local.list) pool.set(v.sid, { ...v, from: "lib" });
  } catch {}
  try {
    const { search } = await import("./search.mjs");
    const api = await search(name);
    for (const v of api.list) {
      if (!pool.has(v.sid)) pool.set(v.sid, { ...v, from: "api" });
      else pool.get(v.sid).from = "both";
    }
  } catch {}

  const all = [...pool.values()];
  const kw = name.replace(/\s+/g, "").toLowerCase();
  for (const v of all) {
    const t = String(v.title || "").replace(/\s+/g, "").toLowerCase();
    if (t === kw) v.rel = 0;
    else if (t.startsWith(kw)) v.rel = 1;
    else if (t.includes(kw)) v.rel = 2;
    else if (kw.length >= 2 && kw.split("").every(c => t.includes(c))) v.rel = 3;
    else v.rel = 4;
    const m = String(v.title).match(/第\s*(\d+)\s*季/);
    v.season = m ? Number(m[1]) : (t.length === kw.length ? 0 : 99);
  }
  all.sort((a, b) => {
    if (a.rel !== b.rel) return a.rel - b.rel;
    if (a.season !== b.season) return a.season - b.season;
    const al = Math.abs(String(a.title).length - kw.length);
    const bl = Math.abs(String(b.title).length - kw.length);
    if (al !== bl) return al - bl;
    return (b.playCount || 0) - (a.playCount || 0);
  });
  return all;
}

// ---------- 任务 ----------
function recordFailure(details) {
  const dir = path.join(DATA_DIR, "logs");
  const file = path.join(dir, "download-errors.jsonl");
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(file) && fs.statSync(file).size > 5 * 1024 * 1024) fs.renameSync(file, file + ".1");
  fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...details }) + "\n", "utf8");
}
const taskQueue = createTaskQueue({ downloadOne, outRoot, getSettings: () => settings, broadcast, recordFailure });
const { tasks, snap, create: createTask } = taskQueue;

// ---------- HTTP ----------
function json(res, code, obj) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(obj));
}
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 1024 * 1024) throw new Error("请求内容过大");
    chunks.push(c);
  }
  const b = Buffer.concat(chunks).toString("utf8");
  return b ? JSON.parse(b) : {};
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = u.pathname;

  // Only the local app origin may change settings or control tasks.
  const origin = req.headers.origin;
  if (origin && origin !== `http://${req.headers.host}`) return json(res, 403, { error: "来源不允许" });

  if (p === "/api/health") return json(res, 200, { ok: true, app: "hongguo", version: "2.0.2" });

  if (p === "/api/events") {
    res.writeHead(200, {
      "content-type": "text/event-stream", "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.write(": ok\n\n");
    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
    return;
  }

  try {
    const staticFiles = { "/": ["index.html", "text/html; charset=utf-8"], "/index.html": ["index.html", "text/html; charset=utf-8"], "/favicon.ico": ["favicon.ico", "image/x-icon"], "/icon.svg": ["icon.svg", "image/svg+xml"] };
    if (Object.hasOwn(staticFiles, p)) {
      const [name, type] = staticFiles[p];
      const body = fs.readFileSync(path.join(BASE_DIR, "gui", name));
      res.writeHead(200, { "content-type": type });
      return res.end(body);
    }
    // 设置
    if (p === "/api/settings" && req.method === "GET") {
      return json(res, 200, { ...settings, resolvedPath: outRoot() });
    }
    if (p === "/api/settings" && req.method === "POST") {
      const b = await readBody(req);
      const next = { ...settings };
      if (typeof b.savePath === "string" && b.savePath.trim()) next.savePath = b.savePath.trim();
      if (["1080p", "720p", "540p", "480p", "360p"].includes(b.quality)) next.quality = b.quality;
      if (b.concurrency != null) next.concurrency = Math.max(1, Math.min(4, Number(b.concurrency) || 2));
      outRoot(next);
      saveSettings(next);
      settings = next;
      taskQueue.pump();
      return json(res, 200, { ...settings, resolvedPath: outRoot() });
    }

    // 选择文件夹
    if (p === "/api/pickFolder" && req.method === "POST") {
      const r = await pickFolder(outRoot());
      return json(res, 200, r);
    }

    // 搜索
    if (p === "/api/search") {
      const q = (u.searchParams.get("q") || "").trim();
      if (!q) return json(res, 400, { error: "缺关键词" });
      const list = await findByName(q);
      return json(res, 200, { list });
    }

    // 剧集列表 + 已有文件
    if (p === "/api/series") {
      const sid = u.searchParams.get("sid");
      if (!sid) return json(res, 400, { error: "缺 sid" });
      const vd = await getEpisodeList(sid);
      const title = String(vd.series_title || "未命名");
      const safe = safeTitle(title);
      const dir = path.join(outRoot(), safe);
      let have = [];
      try {
        have = fs.readdirSync(dir).filter(f => /^\d+\.mp4$/.test(f) && completeFile(path.join(dir, f))).map(f => parseInt(f));
      } catch {}
      return json(res, 200, {
        sid,
        title,
        intro: vd.series_intro || "",
        episodes: (vd.video_list || []).map(v => ({ idx: v.vid_index, vid: v.vid })),
        have,
      });
    }

    // 开始下载
    if (p === "/api/start" && req.method === "POST") {
      const b = await readBody(req);
      if (!b.sid || !Array.isArray(b.episodes) || !b.episodes.length || b.episodes.length > 2000) return json(res, 400, { error: "参数不全" });
      const t = createTask({ title: b.title, episodes: b.episodes, quality: b.quality, sid: b.sid });
      return json(res, 200, { task: snap(t) });
    }

    // 任务
    if (p === "/api/tasks") return json(res, 200, [...tasks.values()].map(snap));

    if (p === "/api/task/retry" && req.method === "POST") {
      const { id } = await readBody(req);
      const t = taskQueue.retry(id);
      return t ? json(res, 200, { ok: true, task: snap(t) }) : json(res, 400, { error: "当前任务没有可重试的失败集数" });
    }
    if (["/api/task/pause", "/api/task/resume", "/api/task/cancel"].includes(p) && req.method === "POST") {
      const { id } = await readBody(req);
      taskQueue.act(id, p.split("/").pop());
      return json(res, 200, { ok: true });
    }

    // 打开目录
    if (p === "/api/openDir" && req.method === "POST") {
      const { dir } = await readBody(req);
      const root = outRoot();
      const target = path.resolve(dir || root);
      const within = base => { const rel = path.relative(base, target); return rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel)); };
      const known = [...tasks.values()].some(t => path.resolve(t.dir) === target);
      if (!within(root) && !known) return json(res, 403, { error: "越权" });
      if (!fs.existsSync(target)) fs.mkdirSync(target, { recursive: true });
      execFile("explorer.exe", [target], { windowsHide: true }, () => {});
      return json(res, 200, { ok: true });
    }

    // 已下载
    if (p === "/api/library") {
      const root = outRoot();
      const dirs = fs.existsSync(root)
        ? fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory())
        : [];
      const out = dirs.map(d => {
        const full = path.join(root, d.name);
        const mp4 = fs.readdirSync(full).filter(f => /^\d+\.mp4$/.test(f) && completeFile(path.join(full, f)));
        const size = mp4.reduce((a, f) => a + fs.statSync(path.join(full, f)).size, 0);
        return { name: d.name, count: mp4.length, size };
      }).filter(x => x.count > 0);
      return json(res, 200, out);
    }

    json(res, 404, { error: "not found" });
  } catch (e) {
    json(res, 500, { error: String(e.message || e) });
  }
});

server.on("error", error => { console.error(error); process.exit(1); });
server.listen(PORT, "127.0.0.1", () => {
  const port = server.address().port;
  if (process.env.HG_READY_FILE) {
    const ready = process.env.HG_READY_FILE;
    fs.mkdirSync(path.dirname(ready), { recursive: true });
    fs.writeFileSync(ready + ".tmp", JSON.stringify({ port, pid: process.pid }));
    fs.renameSync(ready + ".tmp", ready);
  }
  console.log(`红果下载器 GUI → http://127.0.0.1:${port}`);
});

function shutdown() {
  taskQueue.shutdown();
  for (const client of sseClients) client.end();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
if (/^\d+$/.test(process.env.HG_PARENT_PID || "")) {
  const parent = Number(process.env.HG_PARENT_PID);
  setInterval(() => { try { process.kill(parent, 0); } catch { shutdown(); } }, 2000).unref();
}

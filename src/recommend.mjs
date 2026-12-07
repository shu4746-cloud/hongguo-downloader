// recommend.mjs —— 推荐流（并行 + 磁盘缓存 + 预热）
import fs from "node:fs";
import path from "node:path";

const WEB = "https://hongguodanju.com";  // 占位，下面用真的
const WEB_BASE = "https://hongguoduanju.com";
const UA_WEB = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

import { CACHE_DIR } from "./app-paths.mjs";
const CACHE_FILE = path.join(CACHE_DIR, "recommend.json");
const MEM = { list: null, at: 0 };
const TTL_MEM = 20 * 60 * 1000;   // 内存 20 分钟
const TTL_DISK = 6 * 60 * 60 * 1000; // 磁盘 6 小时

function ensureDir() { try { fs.mkdirSync(CACHE_DIR, { recursive: true }); } catch {} }

function loadDisk() {
  try {
    const j = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
    if (Date.now() - j.at < TTL_DISK) return j;
  } catch {}
  return null;
}
function saveDisk(list) {
  try {
    ensureDir();
    fs.writeFileSync(CACHE_FILE, JSON.stringify({ at: Date.now(), list }));
  } catch {}
}

function extractRouter(html) {
  const s = html.indexOf("_ROUTER_DATA");
  if (s < 0) return null;
  const f = html.indexOf("{", s);
  if (f < 0) return null;
  let d = 0, q = false, e = false;
  for (let i = f; i < html.length; i++) {
    const c = html[i];
    if (q) { if (e) e = false; else if (c === "\\") e = true; else if (c === '"') q = false; continue; }
    if (c === '"') q = true;
    else if (c === "{" || c === "[") d++;
    else if (c === "}" || c === "]") {
      d--;
      if (d === 0) { try { return JSON.parse(html.slice(f, i + 1).replace(/\\u002F/g, "/")); } catch { return null; } }
    }
  }
  return null;
}

async function fetchWebCategory(path) {
  try {
    const r = await fetch(`${WEB_BASE}${path}`, {
      headers: { "User-Agent": UA_WEB, Accept: "text/html", "Accept-Language": "zh-CN,zh;q=0.9" },
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) return [];
    const html = await r.text();
    const router = extractRouter(html);
    if (!router) return [];
    const out = [];
    const seen = new Set();
    const walk = (node, depth = 0) => {
      if (depth > 7 || !node) return;
      if (Array.isArray(node)) { node.forEach(n => walk(n, depth + 1)); return; }
      if (typeof node !== "object") return;
      const src = node?.video_data && typeof node.video_data === "object" ? node.video_data : node;
      const sid = String(src?.series_id || src?.seriesId || "").trim();
      const title = String(src?.series_name || src?.series_title || src?.title || "").trim();
      if (/^\d{12,22}$/.test(sid) && title && !seen.has(sid)) {
        seen.add(sid);
        out.push({
          sid, title,
          cover: String(src.series_cover || src.cover || "").replace(/\\u002F/g, "/"),
          episodes: Number(src.episode_cnt || 0),
          intro: String(src.series_intro || "").slice(0, 200),
          playCount: Number(src.series_play_cnt || 0),
          score: Number(src.score || 0),
          copyright: String(src.copyright || ""),
          tags: Array.isArray(src.tags) ? src.tags.map(t => t?.name || t).filter(Boolean) : [],
          source: "web",
        });
        return;
      }
      for (const v of Object.values(node)) walk(v, depth + 1);
    };
    walk(router.loaderData || router);
    return out;
  } catch { return []; }
}

const WEB_PATHS = [
  "/category/real-drama",
  "/category/comic-drama",
  "/category/ai-drama",
];

/** 并发拉取，带超时保护 */
async function fetchAllPages(pages, timeoutMs = 25000) {
  const seen = new Map();
  try {
    const { fetchCategory, fetchWebCategory } = await import("./category.mjs");
    const tasks = [];

    // App 推荐流：offset 0/15/30... 并发
    for (let i = 0; i < Math.min(pages, 4); i++) {
      tasks.push(
        fetchCategory({ offset: i * 15, count: 15 })
          .then(r => r.list)
          .catch(() => [])
      );
    }

    // 网页端：3 个分类 × 每类 pages 页，并发
    for (const path of WEB_PATHS) {
      for (let p = 1; p <= pages; p++) {
        tasks.push(fetchWebCategory(path, p).catch(() => []));
      }
    }

    const results = await Promise.race([
      Promise.all(tasks),
      new Promise(res => setTimeout(() => res([]), timeoutMs)),
    ]);
    for (const list of results) {
      for (const v of list || []) if (!seen.has(v.sid)) seen.set(v.sid, v);
    }
  } catch {}
  return [...seen.values()];
}

/**
 * 获取推荐列表
 * @param {object} opts
 * @param {boolean} opts.forceRefresh 强制刷新（忽略缓存）
 * @param {number} opts.pages App 目录页数
 */
export async function fetchRecommend({ pages = 5, forceRefresh = false, includeWeb = true } = {}) {
  // 1. 内存命中
  if (!forceRefresh && MEM.list && Date.now() - MEM.at < TTL_MEM) {
    return { list: MEM.list, cached: "memory", age: Date.now() - MEM.at };
  }
  // 2. 磁盘命中
  if (!forceRefresh) {
    const disk = loadDisk();
    if (disk) {
      MEM.list = disk.list; MEM.at = disk.at;
      // 后台静默刷新
      refreshInBackground(pages).catch(() => {});
      return { list: disk.list, cached: "disk", age: Date.now() - disk.at };
    }
  }
  // 3. 实时拉取
  const list = await fetchAllPages(pages);
  if (list.length) {
    MEM.list = list; MEM.at = Date.now();
    saveDisk(list);
  }
  return { list, cached: false, age: 0 };
}

let refreshing = null;
async function refreshInBackground(pages) {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const list = await fetchAllPages(pages);
      if (list.length) { MEM.list = list; MEM.at = Date.now(); saveDisk(list); }
    } finally { refreshing = null; }
  })();
  return refreshing;
}

/** 预热：服务启动时调用 */
export function warmup() {
  const disk = loadDisk();
  if (disk) { MEM.list = disk.list; MEM.at = disk.at; }
  // 无论有没有缓存都在后台刷一次
  setTimeout(() => refreshInBackground(5).catch(() => {}), 1500);
}

export function sortRecommend(list, sort = "new") {
  const out = [...list];
  if (sort === "hot") out.sort((a, b) => (b.playCount || 0) - (a.playCount || 0));
  else if (sort === "score") out.sort((a, b) => (b.score || 0) - (a.score || 0));
  return out;
}

// ---- CLI ----
const isMain = process.argv[1] && /recommend(\.mjs)?$/.test(process.argv[1]);
if (isMain) {
  const sort = process.argv[2] || "hot";
  const force = process.argv.includes("--force");
  const t0 = Date.now();
  console.log("获取推荐流…");
  const r = await fetchRecommend({ forceRefresh: force });
  const sorted = sortRecommend(r.list, sort);
  console.log(`耗时 ${Date.now() - t0}ms  共 ${sorted.length} 部  来源=${r.cached || "实时"}`);
  for (const v of sorted.slice(0, 15)) {
    const w = v.playCount >= 10000 ? (v.playCount / 10000).toFixed(0) + "万" : String(v.playCount || 0);
    console.log(`  ${v.title}  ${v.episodes}集  ${w}  ${v.score || "-"}  [${v.source}]`);
  }
}

// indexer.mjs —— 全量剧库索引构建 + 本地搜索
import fs from "node:fs";
import path from "node:path";

import { BASE_DIR, DATA_DIR } from "./app-paths.mjs";

const INDEX_DIR = path.join(DATA_DIR, "out", "index");
const INDEX_FILE = path.join(INDEX_DIR, "library.json");
const MAX_PAGE = 40;   // 实测 34 页后为空，留冗余

export const CATEGORIES = [
  { id: "real", path: "/category/real-drama", name: "真人剧" },
  { id: "comic", path: "/category/comic-drama", name: "漫剧" },
  { id: "ai", path: "/category/ai-drama", name: "AI剧" },
];

function ensure() { try { fs.mkdirSync(INDEX_DIR, { recursive: true }); } catch {} }

export function loadIndex() {
  for (const file of [INDEX_FILE, path.join(BASE_DIR, "out", "index", "library.json")]) {
    try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
  }
  return null;
}

export function saveIndex(data) {
  ensure();
  fs.writeFileSync(INDEX_FILE, JSON.stringify(data));
}

export function indexStats() {
  const j = loadIndex();
  if (!j) return { exists: false, total: 0, updatedAt: null };
  return {
    exists: true,
    total: j.items.length,
    updatedAt: j.updatedAt,
    byCat: j.byCat || {},
  };
}

/**
 * 全量爬取（并发拉页，逐页落盘）
 * onProgress({ cat, page, got, total })
 */
export async function buildIndex({ onProgress = () => {}, maxPage = MAX_PAGE, concurrency = 6, force = false } = {}) {
  const { fetchWebCategory } = await import("./category.mjs");
  const existing = force ? null : loadIndex();
  const map = new Map();
  if (existing?.items) for (const v of existing.items) map.set(v.sid, v);

  const byCat = {};
  let fetched = 0;

  for (const cat of CATEGORIES) {
    byCat[cat.id] = 0;
    let page = 1;
    let emptyStreak = 0;

    while (page <= maxPage) {
      const batch = [];
      for (let i = 0; i < concurrency && page + i <= maxPage; i++) {
        batch.push(fetchWebCategory(cat.path, page + i).catch(() => []));
      }
      const results = await Promise.all(batch);

      let added = 0;
      for (let i = 0; i < results.length; i++) {
        const list = results[i];
        if (!list.length) { emptyStreak++; continue; }
        emptyStreak = 0;
        for (const v of list) {
          if (!map.has(v.sid)) {
            map.set(v.sid, { ...v, cat: cat.id });
            added++;
            byCat[cat.id]++;
          }
        }
      }
      fetched += added;
      page += concurrency;
      onProgress({ cat: cat.id, page: page - 1, got: added, total: map.size });

      if (emptyStreak >= concurrency * 2) break;   // 连续两批都空 = 到顶
      await new Promise(r => setTimeout(r, 150));
    }
  }

  const items = [...map.values()];
  const data = { updatedAt: Date.now(), items, byCat, total: items.length };
  saveIndex(data);
  return { total: items.length, byCat, fetched };
}

/** 本地搜索（标题 / 标签 / 简介 模糊匹配） */
export function searchLocal(keyword, { limit = 200 } = {}) {
  const j = loadIndex();
  if (!j?.items) return { list: [], total: 0, ready: false };
  const kw = String(keyword).trim().toLowerCase();
  if (!kw) return { list: [], total: j.items.length, ready: true };

  const scored = [];
  for (const v of j.items) {
    const title = String(v.title || "").toLowerCase();
    const tags = (v.tags || []).join(" ").toLowerCase();
    const intro = String(v.intro || "").toLowerCase();

    let score = 0;
    let relevance = "related";
    if (title.includes(kw)) { score = 1000 - title.indexOf(kw); relevance = "exact"; }
    else if (tags.includes(kw)) { score = 500; relevance = "partial"; }
    else if (kw.length >= 2 && kw.split("").every(ch => title.includes(ch))) { score = 300; relevance = "partial"; }
    else if (intro.includes(kw)) { score = 100; relevance = "related"; }
    else continue;

    scored.push({ ...v, relevance, _score: score });
  }

  scored.sort((a, b) => {
    const order = { exact: 0, partial: 1, related: 2 };
    const d = order[a.relevance] - order[b.relevance];
    if (d !== 0) return d;
    if (b._score !== a._score) return b._score - a._score;
    return (b.playCount || 0) - (a.playCount || 0);
  });

  const list = scored.slice(0, limit).map(({ _score, ...rest }) => rest);
  return { list, total: scored.length, ready: true };
}

// ---- CLI ----
const isMain = process.argv[1] && /indexer(\.mjs)?$/.test(process.argv[1]);
if (isMain) {
  const cmd = process.argv[2] || "build";
  if (cmd === "build") {
    const force = process.argv.includes("--force");
    console.log("开始构建全量剧库索引…");
    const t0 = Date.now();
    let lastLog = 0;
    const r = await buildIndex({
      force,
      onProgress: ({ cat, page, got, total }) => {
        const now = Date.now();
        if (now - lastLog > 1500) {
          lastLog = now;
          console.log(`  ${cat} page=${page}  +${got}  累计 ${total}`);
        }
      },
    });
    console.log(`\n完成: ${r.total} 部  耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    console.log(`  真人剧 ${r.byCat.real}  漫剧 ${r.byCat.comic}  AI剧 ${r.byCat.ai}`);
  } else if (cmd === "stats") {
    const s = indexStats();
    if (!s.exists) console.log("索引不存在，运行 node indexer.mjs build");
    else console.log(`索引 ${s.total} 部  更新于 ${new Date(s.updatedAt).toLocaleString("zh-CN")}\n  ${JSON.stringify(s.byCat)}`);
  } else if (cmd === "search") {
    const kw = process.argv[3] || "";
    const r = searchLocal(kw);
    console.log(`本地搜索「${kw}」 ${r.total} 条\n`);
    r.list.slice(0, 20).forEach(v => console.log(`  ${v.title}  ${v.episodes}集  [${v.relevance}]  ${(v.tags || []).slice(0, 2).join("/")}`));
  }
}

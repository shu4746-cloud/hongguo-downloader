// category.mjs —— 分类（网页端 3 大类 + App 推荐流）
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const legacySign = require("./hglib/sign-legacy.cjs");

const HOST = "https://api5-normal-sinfonlineb.fqnovel.com";
const API = "/reading/distribution/category/landpage/v/";
const WEB = "https://hongguoduanju.com";
const UA = "com.phoenix.read/73532 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)";
const UA_WEB = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36";
const PROCESS_NONCE = crypto.randomBytes(18).toString("base64url");
const PROCESS_STARTED = Date.now();
const localId = () => String(1000000000000000n + BigInt("0x" + crypto.randomBytes(6).toString("hex")));

import crypto from "node:crypto";

const DEVICE = {
  ac: "wifi", channel: "update_64", aid: "8662", app_name: "novelread",
  version_code: "73532", version_name: "7.3.5.32", device_platform: "android", os: "android",
  ssmix: "a", device_type: "25053RT47C", device_brand: "Redmi", language: "zh", os_api: "36",
  os_version: "16", manifest_version_code: "73532", resolution: "1280*2772", dpi: "520",
  update_version_code: "73532", host_abi: "arm64-v8a", dragon_device_type: "phone", pv_player: "73532",
  compliance_status: "0", need_personal_recommend: "1", player_so_load: "1", is_android_pad_screen: "0",
};

/**
 * 网页端分类路径（实测内容各不相同）
 * 注意：query 参数（category_id / categoryId / genre_type）在 SSR 层全部无效
 */
export const WEB_CATEGORIES = [
  { id: "all", name: "全部推荐", path: null },
  { id: "real", name: "真人剧", path: "/category/real-drama" },
  { id: "comic", name: "漫剧", path: "/category/comic-drama" },
  { id: "ai", name: "AI剧", path: "/category/ai-drama" },
];

function pyEnc(vals) {
  return Object.entries(vals).map(([k, v]) => {
    const e = (x) => encodeURIComponent(String(x == null ? "" : x)).replace(/[!'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    return `${e(k)}=${e(v)}`;
  }).join("&");
}
const u32 = (v) => Number(v) >>> 0;
const le32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(u32(v)); return b; };
const be32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32BE(u32(v)); return b; };
const md5 = (b) => crypto.createHash("md5").update(b).digest("hex").toUpperCase();

function normalizeCover(url) {
  if (!url) return "";
  let u = String(url).replace(/\\u002F/g, "/");
  u = u.replace(/\/\/(p\d+)-reading-sign\.fqnovelpic\.com/, "//p3-novel.byteimg.com");
  u = u.replace(/~tplv-[^/?#]+/, "~tplv-shrink:600:0.image");
  u = u.replace(/\.heic(\?|$)/i, ".image$1");
  u = u.replace(/x-signature=[^&]*&?/, "");
  return u;
}

// ---------- App 推荐流（category_id 参数无效，只能当推荐用）----------
export async function categoryRequest(payload) {
  const device = { ...DEVICE, iid: localId(), device_id: localId() };
  const body = Buffer.from(JSON.stringify(payload));
  const khronos = Math.floor(Date.now() / 1000);
  const ticketBase = Date.now();
  let query, url, requestTicket, branch = -1;
  for (let n = 0; n < 128; n++) {
    requestTicket = ticketBase + n;
    query = pyEnc({ ...device, ts: String(khronos), _rticket: String(requestTicket) });
    url = `${HOST}${API}?${query}`;
    branch = legacySign.branchOf(url, body, khronos);
    if (branch === 0) break;
  }
  const headers = {
    "User-Agent": UA, Accept: "application/json", "Accept-Encoding": "identity",
    "x-xs-from-web": "0", "sdk-version": "2", "x-ss-dp": "8662",
    "x-tt-store-region": "cn", "x-tt-store-region-src": "did",
    "x-ss-req-ticket": String(requestTicket), "x-khronos": String(khronos),
    "x-gorgon": legacySign.signGorgon(query, body, khronos, Math.floor(Math.random() * 65536)),
    "x-ladon": be32(khronos).toString("base64"),
    "x-argus": le32(khronos).toString("base64"),
    "x-helios": legacySign.signHelios(khronos, Math.floor(Math.random() * 0x100000000)),
    "x-medusa": legacySign.signMedusa(url, body, khronos, device, { nonce: PROCESS_NONCE, startedAt: PROCESS_STARTED }),
    "x-tt-dt": "",
    "Content-Type": "application/json; charset=utf-8",
    "x-ss-stub": md5(body),
  };
  const r = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(20000) });
  const t = await r.text();
  if (!t.length) throw new Error(`分类空响应 HTTP ${r.status}`);
  return JSON.parse(t);
}

export function parseList(json) {
  const d = json.data || {};
  const items = d.video_data || [];
  return {
    hasMore: Boolean(d.has_more),
    nextOffset: Number(d.next_offset || 0),
    sessionId: d.session_id || "",
    list: items.map(v => {
      let tags = [];
      try {
        const arr = typeof v.category_schema === "string" ? JSON.parse(v.category_schema) : v.category_schema;
        if (Array.isArray(arr)) tags = arr.map(c => c.name).filter(Boolean);
      } catch {}
      return {
        sid: String(v.series_id || ""),
        title: String(v.title || ""),
        cover: normalizeCover(v.cover),
        episodes: Number(v.episode_cnt || 0),
        firstVid: String(v.vid || ""),
        intro: String(v.video_desc || "").slice(0, 200),
        playCount: Number(v.play_cnt || 0),
        score: Number(v.score || 0),
        copyright: String(v.copyright || ""),
        vertical: Boolean(v.vertical),
        contentType: Number(v.content_type || 0),
        tags,
      };
    }).filter(v => /^\d{12,22}$/.test(v.sid)),
  };
}

// ---------- 网页端分类 ----------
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

export async function fetchWebCategory(pathname, page = 1) {
  const url = WEB + pathname + (page > 1 ? `?page=${page}` : "");
  const r = await fetch(url, {
    headers: { "User-Agent": UA_WEB, Accept: "text/html", "Accept-Language": "zh-CN,zh;q=0.9" },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) return [];
  const html = await r.text();
  const router = extractRouter(html);
  if (!router) return [];
  const out = [], seen = new Set();
  const walk = (n, dep = 0) => {
    if (dep > 7 || !n) return;
    if (Array.isArray(n)) { n.forEach(x => walk(x, dep + 1)); return; }
    if (typeof n !== "object") return;
    const src = n?.video_data && typeof n.video_data === "object" ? n.video_data : n;
    const sid = String(src?.series_id || "").trim();
    const title = String(src?.series_name || src?.series_title || src?.title || "").trim();
    if (/^\d{12,22}$/.test(sid) && title && !seen.has(sid)) {
      seen.add(sid);
      let tags = [];
      if (Array.isArray(src.tags)) tags = src.tags.map(t => t?.name || t).filter(Boolean);
      out.push({
        sid, title,
        cover: normalizeCover(src.series_cover || src.cover || ""),
        episodes: Number(src.episode_cnt || 0),
        intro: String(src.series_intro || "").slice(0, 200),
        playCount: Number(src.series_play_cnt || 0),
        score: Number(src.score || 0),
        copyright: String(src.copyright || ""),
        tags,
        source: "web",
      });
      return;
    }
    for (const v of Object.values(n)) walk(v, dep + 1);
  };
  walk(router.loaderData || router);
  return out;
}

// ---------- 缓存 ----------
const MEM = new Map();
const MEM_TTL = 20 * 60 * 1000;
const DISK_TTL = 6 * 60 * 60 * 1000;
import { CACHE_DIR } from "./app-paths.mjs";

function diskPath(key) { return path.join(CACHE_DIR, `cat_${key}.json`); }
function loadDisk(key) {
  try {
    const j = JSON.parse(fs.readFileSync(diskPath(key), "utf8"));
    if (Date.now() - j.at < DISK_TTL) return j;
  } catch {}
  return null;
}
function saveDisk(key, list) {
  try { fs.mkdirSync(CACHE_DIR, { recursive: true }); fs.writeFileSync(diskPath(key), JSON.stringify({ at: Date.now(), list })); } catch {}
}

/** 兼容旧调用：拉 App 推荐流 */
export async function fetchCategory({ offset = 0, count = 15 } = {}) {
  const json = await categoryRequest({ category_id: 0, page: 1, offset, count });
  return parseList(json);
}

/**
 * 分类/推荐统一入口
 * catId: "all" | "real" | "comic" | "ai"
 */
export async function fetchCategoryMulti({ catId = "all", pages = 2, count = 15, forceRefresh = false } = {}) {
  const key = `${catId}:${pages}`;
  if (!forceRefresh) {
    const mem = MEM.get(key);
    if (mem && Date.now() - mem.at < MEM_TTL) return mem.list;
    const disk = loadDisk(catId);
    if (disk) {
      MEM.set(key, { list: disk.list, at: disk.at });
      refreshBg(catId, pages, count).catch(() => {});
      return disk.list;
    }
  }
  const list = await pull(catId, pages, count);
  if (list.length) { MEM.set(key, { list, at: Date.now() }); saveDisk(catId, list); }
  return list;
}

async function pull(catId, pages, count) {
  const cat = WEB_CATEGORIES.find(c => c.id === catId);
  if (cat && cat.path) {
    // 网页端分类：并发拉多页（每页 24 部，实测 25 页全不重复）
    const pageNums = Array.from({ length: Math.max(pages, 1) }, (_, i) => i + 1);
    const results = await Promise.all(
      pageNums.map(p => fetchWebCategory(cat.path, p).catch(() => []))
    );
    const seen = new Set(), out = [];
    for (const l of results) for (const v of l) if (!seen.has(v.sid)) { seen.add(v.sid); out.push(v); }
    if (out.length) return out;
  }
  // App 推荐流（catId=all 或网页端失败时）
  const offsets = Array.from({ length: pages }, (_, i) => i * count);
  const results = await Promise.all(
    offsets.map(off => fetchCategory({ offset: off, count }).then(r => r.list).catch(() => []))
  );
  const seen = new Set(), out = [];
  for (const l of results) for (const v of l) if (!seen.has(v.sid)) { seen.add(v.sid); out.push(v); }
  return out;
}

const refreshing = new Set();
async function refreshBg(catId, pages, count) {
  if (refreshing.has(catId)) return;
  refreshing.add(catId);
  try {
    const list = await pull(catId, pages, count);
    if (list.length) { MEM.set(`${catId}:${pages}`, { list, at: Date.now() }); saveDisk(catId, list); }
  } finally { refreshing.delete(catId); }
}

export function warmupCategories() {
  setTimeout(async () => {
    for (const c of WEB_CATEGORIES) {
      try { await fetchCategoryMulti({ catId: c.id, pages: 2 }); } catch {}
    }
  }, 2000);
}

// ---- CLI ----
const isMain = process.argv[1] && /category(\.mjs)?$/.test(process.argv[1]);
if (isMain) {
  const catId = process.argv[2] || "all";
  const pages = Number(process.argv[3] || 2);
  console.log(`分类 ${catId}  拉 ${pages} 页`);
  const t0 = Date.now();
  const list = await fetchCategoryMulti({ catId, pages, forceRefresh: true });
  console.log(`${Date.now() - t0}ms  共 ${list.length} 部\n`);
  list.slice(0, 20).forEach(v => {
    const w = v.playCount >= 10000 ? (v.playCount / 10000).toFixed(0) + "万" : String(v.playCount || 0);
    console.log(`  ${v.title}  ${v.episodes}集  ${w}  ${v.score || "-"}  ${(v.tags || []).slice(0, 2).join("/")}`);
  });
}

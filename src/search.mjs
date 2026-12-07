// search.mjs —— 红果 App 搜索（可用版）
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CACHE_DIR } from "./app-paths.mjs";
import { createRequire } from "node:module";
import { registerDevice } from "./hgdl.mjs";

const require = createRequire(import.meta.url);
const legacySign = require("./hglib/sign-legacy.cjs");

const SEARCH_API = "https://api5-normal-sinfonlinea.fqnovel.com/reading/bookapi/search/tab/v";
const SEARCH_UA = "com.phoenix.read/72232 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)";
const PROCESS_NONCE = crypto.randomBytes(18).toString("base64url");
const PROCESS_STARTED = Date.now();

const DEVICE = {
  ac: "wifi", channel: "update_64", aid: "8662", app_name: "novelread",
  version_code: "72232", version_name: "7.2.2.32", device_platform: "android", os: "android",
  ssmix: "a", device_type: "25053RT47C", device_brand: "Redmi", language: "zh", os_api: "36",
  os_version: "16", manifest_version_code: "72232", resolution: "1280*2772", dpi: "520",
  update_version_code: "72232", host_abi: "arm64-v8a", dragon_device_type: "phone", pv_player: "72232",
  compliance_status: "0", need_personal_recommend: "1", player_so_load: "1", is_android_pad_screen: "0",
};

function pyEnc(vals) {
  return Object.entries(vals).map(([k, v]) => {
    const e = (x) => encodeURIComponent(String(x == null ? "" : x)).replace(/[!'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    return `${e(k)}=${e(v)}`;
  }).join("&");
}
const u32 = (v) => Number(v) >>> 0;
const le32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(u32(v)); return b; };
const be32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32BE(u32(v)); return b; };

/** 用给定身份搜索，返回原始 JSON */
export async function searchWith(identity, keyword, { page = 1, count = 20, offset = null } = {}) {
  const device = { ...DEVICE, iid: identity.iid, device_id: identity.device_id, cdid: identity.cdid };
  const khronos = Math.floor(Date.now() / 1000);
  const ticketBase = Date.now();
  const base = {
    ...device,
    query: String(keyword).slice(0, 80),
    count: String(count),
    tab_type: "11",
    bookshelf_search_plan: "4",
    use_correct: "true",
    user_is_login: "0",
    offset: String(offset != null ? offset : (page - 1) * count),
  };

  let requestTicket, query, url, branch = -1;
  for (let n = 0; n < 128; n++) {
    requestTicket = ticketBase + n;
    query = pyEnc({ ...base, ts: String(khronos), _rticket: String(requestTicket) });
    url = `${SEARCH_API}?${query}`;
    branch = legacySign.branchOf(url, null, khronos);
    if (branch === 0) break;
  }
  if (branch !== 0) throw new Error("签名分支未命中");

  const headers = {
    "User-Agent": SEARCH_UA,
    Accept: "application/json; charset=utf-8,application/x-protobuf",
    "x-ss-req-ticket": String(requestTicket),
    "x-tt-request-tag": "t=0;n=0",
    "sdk-version": "2",
    "passport-sdk-version": "50561",
    "x-xs-from-web": "0",
    "x-khronos": String(khronos),
    "x-ladon": be32(khronos).toString("base64"),
    "x-argus": le32(khronos).toString("base64"),
    "x-gorgon": legacySign.signGorgon(query, null, khronos, Math.floor(Math.random() * 65536)),
    "x-helios": legacySign.signHelios(khronos, Math.floor(Math.random() * 0x100000000)),
    "x-medusa": legacySign.signMedusa(url, null, khronos, device, { nonce: PROCESS_NONCE, startedAt: PROCESS_STARTED }),
    "x-tt-dt": "",
  };

  const r = await fetch(url, { method: "GET", headers, signal: AbortSignal.timeout(20000) });
  const t = await r.text();
  if (!t.length) throw new Error(`搜索空响应 HTTP ${r.status}`);
  return JSON.parse(t);
}

/** 把 .heic 封面换成浏览器能显示的 jpg */
function normalizeCover(url) {
  if (!url) return "";
  let u = String(url).replace(/\\u002F/g, "/");
  // 去掉签名/过期参数，换 tplv 为普通缩放
  u = u.replace(/~tplv-[^/?#]+/, "~tplv-shrink:600:0.image");
  u = u.replace(/\.heic(\?|$)/i, ".image$1");
  return u;
}

/** 从一个 video_data[0] 提取剧集条目 */
function fromVideoData(v0, fallbackSid = "") {
  if (!v0) return null;
  const vd = v0.video_detail || {};
  const sid = String(v0.series_id || fallbackSid || "");
  if (!/^\d{12,22}$/.test(sid)) return null;
  const title = vd.series_title || v0.raw_book_name || v0.alias_name || v0.title || "";
  const tags = Array.isArray(v0.category_schema) ? v0.category_schema.map(c => c?.name).filter(Boolean) : [];
  return {
    sid,
    title,
    cover: normalizeCover(v0.cover),
    episodes: Number(v0.episode_cnt || 0),
    intro: String(vd.series_intro || "").slice(0, 300),
    firstVid: String(v0.vid || ""),
    playCount: Number(v0.play_cnt || 0),
    hotText: String(v0.rec_text || ""),
    score: Number(v0.score || 0),
    copyright: String(v0.copyright || ""),
    tags,
    status: String(vd.episode_right_text || ""),
    contentType: Number(v0.content_type || 0),
  };
}

/** 解析搜索结果 -> 剧集列表（含系列剧聚合卡） */
export function parseSearchResult(json) {
  const out = [];
  const seen = new Set();
  const push = (item) => {
    if (!item || seen.has(item.sid)) return;
    seen.add(item.sid);
    out.push(item);
  };

  const tabs = json.search_tabs || [];
  for (const tab of tabs) {
    for (const item of tab.data || []) {
      // 1. 普通剧集卡
      if (item.show_type === 369 && Array.isArray(item.video_data) && item.video_data.length) {
        push(fromVideoData(item.video_data[0], item.book_id));
        continue;
      }
      // 2. 系列剧 / 其他版本 聚合卡（多季都在 lynx_data.cell_data 里）
      if ((item.show_type === 612 || item.cell_name === "系列剧" || item.cell_name === "其他版本") && item.lynx_data) {
        let lynx = item.lynx_data;
        if (typeof lynx === "string") { try { lynx = JSON.parse(lynx); } catch { lynx = null; } }
        const cells = lynx?.cell_data || [];
        for (const c of cells) {
          if (Array.isArray(c.video_data) && c.video_data.length) {
            push(fromVideoData(c.video_data[0], c.book_id));
          }
          // 有些嵌套更深
          if (c.cell_data && Array.isArray(c.cell_data)) {
            for (const cc of c.cell_data) {
              if (Array.isArray(cc.video_data) && cc.video_data.length) {
                push(fromVideoData(cc.video_data[0], cc.book_id));
              }
            }
          }
        }
      }
    }
  }
  return out;
}

// ---------- 搜索专用设备（复用，不每集换）----------
const IDENTITY_FILE = path.join(CACHE_DIR, "search_identity.json");
let cachedIdentity = null;

function loadIdentity() {
  if (cachedIdentity) return cachedIdentity;
  try {
    const j = JSON.parse(fs.readFileSync(IDENTITY_FILE, "utf8"));
    if (j.device_id && j.iid && j.cdid && Date.now() - j.at < 24 * 60 * 60 * 1000) {
      cachedIdentity = j;
      return j;
    }
  } catch {}
  return null;
}

function saveIdentity(id) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(IDENTITY_FILE, JSON.stringify({ ...id, at: Date.now() }));
  } catch {}
  cachedIdentity = id;
}

async function getSearchIdentity() {
  const got = loadIdentity();
  if (got) return got;
  const id = await registerDevice();
  saveIdentity(id);
  return id;
}

/** 预热：启动时注册一次搜索设备 */
export async function warmupSearchIdentity() {
  setTimeout(async () => {
    try { await getSearchIdentity(); } catch {}
  }, 4000);
}

// ---------- 搜索结果缓存 ----------
const SEARCH_CACHE = new Map();
const SEARCH_TTL = 10 * 60 * 1000;   // 10 分钟

// 关键词 -> 分类 ID 映射（题材词走分类补充）
const GENRE_MAP = {
  "爱情": 1, "甜宠": 1, "恋爱": 1, "言情": 1,
  "都市": 2, "职场": 2, "豪门": 2, "霸总": 2, "霸道总裁": 2, "总裁": 2, "宠妻": 2,
  "玄幻": 3, "仙侠": 3, "修仙": 3, "穿越": 3, "重生": 3, "战神": 3, "龙王": 3, "赘婿": 3, "兵王": 3,
  "悬疑": 4, "推理": 4, "惊悚": 4, "探案": 4,
  "古装": 5, "宫斗": 5, "武侠": 5, "宫廷": 5, "权谋": 5,
  "喜剧": 6, "搞笑": 6, "轻喜": 6,
  "恐怖": 7, "灵异": 7, "鬼": 7, "怪谈": 7,
};

/** 按标题相关度分组排序 */
function groupByRelevance(list, kw) {
  const kwNorm = String(kw).replace(/\s+/g, "").toLowerCase();
  const scored = list.map(v => {
    const t = String(v.title || "").replace(/\s+/g, "").toLowerCase();
    let rel;
    if (!kwNorm) rel = "related";
    else if (t.includes(kwNorm)) rel = "exact";
    else if (kwNorm.length >= 2 && kwNorm.split("").every(ch => t.includes(ch))) rel = "partial";
    else rel = "related";
    return { ...v, relevance: rel };
  });
  const order = { exact: 0, partial: 1, related: 2 };
  scored.sort((a, b) => {
    const d = order[a.relevance] - order[b.relevance];
    if (d !== 0) return d;
    return (b.playCount || 0) - (a.playCount || 0);
  });
  return {
    list: scored,
    exact: scored.filter(v => v.relevance !== "related"),
    related: scored.filter(v => v.relevance === "related"),
  };
}

/** 一步到位：复用设备 + 并行多页搜索 + 推荐流补充 + 去重（带缓存） */
export async function search(keyword, opts = {}) {
  const kw = String(keyword).trim();
  const cacheKey = kw.toLowerCase();

  // 缓存命中：重新算分组（缓存可能是旧格式）
  if (!opts.forceRefresh) {
    const hit = SEARCH_CACHE.get(cacheKey);
    if (hit && Date.now() - hit.at < SEARCH_TTL) {
      const g = groupByRelevance(hit.raw || hit.list, kw);
      return { json: null, list: g.list, exact: g.exact, related: g.related, identity: hit.identity, cached: true };
    }
  }

  let identity = loadIdentity();
  if (!identity) {
    identity = await registerDevice();
    saveIdentity(identity);
  }

  const seen = new Map();
  const offsets = opts.offsets || [0, 20];

  const doSearch = async (id) => {
    const tasks = offsets.map(off =>
      searchWith(id, kw, { offset: off, count: 20 })
        .then(j => parseSearchResult(j))
        .catch(() => [])
    );
    return Promise.all(tasks);
  };

  let pageResults = await doSearch(identity);

  // 全部失败 -> 换新设备重试一次
  if (pageResults.every(r => r.length === 0)) {
    try {
      const fresh = await registerDevice();
      saveIdentity(fresh);
      pageResults = await doSearch(fresh);
      identity = fresh;
    } catch {}
  }

  // 推荐流补充
  let recMatched = [];
  if (opts.supplement !== false) {
    try {
      const { fetchRecommend } = await import("./recommend.mjs");
      const rec = await fetchRecommend({ pages: 4 });
      recMatched = rec.list.filter(v => v.title && v.title.includes(kw));
    } catch {}
  }

  for (const list of pageResults) {
    for (const item of list) if (!seen.has(item.sid)) seen.set(item.sid, item);
  }
  for (const v of recMatched) {
    if (!seen.has(v.sid)) {
      seen.set(v.sid, {
        sid: v.sid, title: v.title, cover: v.cover, episodes: v.episodes,
        intro: v.intro, firstVid: v.firstVid || "", playCount: v.playCount,
        hotText: "", score: v.score, copyright: v.copyright,
        tags: v.tags || [], status: "", contentType: 0, source: "recommend",
      });
    }
  }

  const raw = [...seen.values()];
  let g = groupByRelevance(raw, kw);

  // 精确命中太少 且 关键词是题材词 -> 用分类补充
  if (g.exact.length < 3) {
    const cid = GENRE_MAP[kw] ?? GENRE_MAP[kw.replace(/[剧片]$/, "")];
    if (cid != null) {
      try {
        const { fetchCategoryMulti } = await import("./category.mjs");
        const catList = await fetchCategoryMulti({ categoryId: cid, pages: 2 });
        const exist = new Set(raw.map(v => v.sid));
        for (const v of catList) {
          if (!exist.has(v.sid)) {
            raw.push({ ...v, source: "category", relevance: "related" });
            exist.add(v.sid);
          }
        }
        g = groupByRelevance(raw, kw);
      } catch {}
    }
  }

  if (raw.length) {
    SEARCH_CACHE.set(cacheKey, { raw, at: Date.now(), identity: { device_id: identity.device_id } });
    if (SEARCH_CACHE.size > 100) {
      const oldest = [...SEARCH_CACHE.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) SEARCH_CACHE.delete(oldest[0]);
    }
  }

  return { json: null, list: g.list, exact: g.exact, related: g.related, identity, cached: false };
}

// ---- CLI ----
const isMain = process.argv[1] && /search(\.mjs)?$/.test(process.argv[1]);
if (isMain) {
  const kw = process.argv[2] || "我合成了全世界";
  console.log(`搜索: "${kw}"`);
  const t0 = Date.now();
  try {
    const { json, list, identity } = await search(kw);
    console.log(`HTTP OK  ${Date.now() - t0}ms  code=${json.code} ${json.message}`);
    console.log(`设备: ${identity.device_id}`);
    console.log(`找到 ${list.length} 部剧\n`);
    for (const s of list.slice(0, 12)) {
      console.log(`  ${s.title}`);
      console.log(`    sid=${s.sid}${s.episodes ? "  " + s.episodes + " 集" : ""}${s.category ? "  " + s.category : ""}`);
    }
    fs.writeFileSync("out/search_result.json", JSON.stringify(json, null, 2));
    fs.writeFileSync("out/search_parsed.json", JSON.stringify(list, null, 2));
    console.log("\n已保存 out/search_result.json / out/search_parsed.json");
  } catch (e) {
    console.log("失败:", e.message);
  }
}

// hgdl.mjs —— 完整下载 + 解密一条龙
import crypto from "node:crypto";
import { gzipSync } from "node:zlib";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { CACHE_DIR } from "./app-paths.mjs";
import { createIdentityStore } from "./identity-cache.mjs";
import { requestWithRetry, DownloadError, redactError } from "./request-utils.mjs";
import { deriveSpadeKeyHex, decryptCencMp4 } from "./cenc.mjs";

const require = createRequire(import.meta.url);
const deviceCrypto = require("./hglib/device-crypto.cjs");
const { signPlayer } = require("./hglib/protocol-551.cjs");

const REGISTER_HOSTS = ["log5-applog-lf.fqnovel.com", "log5-applog-hl.fqnovel.com", "log5-applog-lq.fqnovel.com"];
const PLAYBACK_HOSTS = ["api5-normal-sinfonlineb.fqnovel.com", "api5-normal-sinfonlinea.fqnovel.com", "api5-normal-hl.fqnovel.com"];
const VIDEO_TAB_PATH = "/reading/bookapi/video_tab/multi_video_model/v1/";
const DETAIL_PATH = "/novel/player/multi_video_detail/preload/v1";
const PLAYBACK_UA = "com.phoenix.read/71532 (Linux; U; Android 9; SM-N9860; Build/PQ3A.190705.10241111;tt-ok/3.12.13.20)";
const BASE_DEVICE = { ac: "wifi", channel: "update_64", aid: "8662", app_name: "novelread", version_code: "71332", version_name: "7.1.3.32", device_platform: "android", os: "android", ssmix: "a", device_type: "25053RT47C", device_brand: "Redmi", language: "zh", os_api: "36", os_version: "16", manifest_version_code: "71332", resolution: "1280*2772", dpi: "520", update_version_code: "71332", host_abi: "arm64-v8a", dragon_device_type: "phone", pv_player: "71332", compliance_status: "0", need_personal_recommend: "1", player_so_load: "1", is_android_pad_screen: "0" };
const TAB_DEVICE = { ...BASE_DEVICE, version_code: "73932", version_name: "7.3.9.32", manifest_version_code: "73932", update_version_code: "73932", pv_player: "73932" };
const DETAIL_DEVICE = { ...BASE_DEVICE, version_code: "71532", version_name: "7.1.5.32", manifest_version_code: "71532", update_version_code: "71532", pv_player: "71532" };
const TAB_VALUES = { video_id_type: "0", device_level: "1", need_all_video_definition: "1", need_mp4_align: "0", use_os_player: "0", video_platform: "1024", source: "0", from_video_id: "" };
const DETAIL_BIZ = { detail_page_version: 0, disable_digg_stat: false, need_all_video_definition: false, need_mp4_align: false, screen_width_px: "900", source: 7, use_os_player: false, use_server_dns: false };

let regIdx = 0, hostIdx = 0;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const md5hex = (b) => crypto.createHash("md5").update(b).digest("hex").toUpperCase();
function pyEnc(vals) {
  return Object.entries(vals).map(([k, v]) => {
    const e = (x) => encodeURIComponent(String(x == null ? "" : x)).replace(/[!'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    return `${e(k)}=${e(v)}`;
  }).join("&");
}

async function registerFreshDevice({ signal } = {}) {
  const now = Date.now();
  const cdid = crypto.randomUUID();
  const header = {
    display_name: "红果免费短剧", update_version_code: 73932, manifest_version_code: 73932, app_version_minor: "7.3.9.32",
    aid: 8662, channel: "update_64", package: "com.phoenix.read", app_version: "7.3.9.32", version_code: 73932,
    sdk_version: "3.7.0-rc.34-fanqie-xiaoshuo", sdk_target_version: 29, git_hash: "3a88f4e", os: "Android",
    os_version: "16", os_api: 36, device_model: "25053RT47C", device_brand: "Redmi", device_manufacturer: "Redmi",
    cpu_abi: "arm64-v8a", release_build: "b5e187f", density_dpi: 520, display_density: "mdpi", resolution: "1280x2772",
    language: "zh", timezone: 8, access: "wifi", not_request_sender: 0, carrier: "CHINA MOBILE", mcc_mnc: "46000",
    rom: "eng.root.20231116.160340", rom_version: "W528JS release-keys", cdid, sig_hash: "56a962410c494bbaf0b58dba20cae56f",
    openudid: crypto.randomBytes(8).toString("hex"), clientudid: crypto.randomUUID(), ipv6_list: [], region: "CN",
    tz_name: "Asia/Shanghai", tz_offset: 28800, sim_region: "cn", sim_serial_number: [], oaid_may_support: false,
    req_id: crypto.randomUUID(), device_platform: "android",
    custom: { account_region_src: "fallback", account_region: "cn", host_bit: 64, dragon_device_type: "phone" },
    pre_installed_channel: "", apk_first_install_time: now, is_system_app: 0, sdk_flavor: "china", guest_mode: 0,
  };
  const { data } = deviceCrypto.sealRegisterPayload({ header, genTime: now });
  const host = REGISTER_HOSTS[regIdx++ % REGISTER_HOSTS.length];
  const url = `https://${host}/service/2/device_register/?tt_data=a&cronet_version=8d40f833_2026-03-03&ttnet_version=4.2.243.31-douyin&use_store_region_cookie=1`;
  const { value: j, attempts } = await requestWithRetry(url, {
    method: "POST",
    headers: {
      "User-Agent": "com.phoenix.read/72232 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)",
      Accept: "application/json", "Content-Type": "application/octet-stream;tt-data=a", "log-encode-type": "gzip",
      "x-ss-dp": "8662", "x-ss-req-ticket": String(now), "x-vc-bdturing-sdk-version": "4.0.3.cn", lc: "101",
      "sdk-version": "2", "passport-sdk-version": "5051452", "x-neptune": "-8|50:51:59:30:40:47:49:39", "x-ss-stub": md5hex(data),
    },
    body: data, signal,
  }, { stage: "register", timeoutMs: 15000 });
  const pick = (n) => { const s = j[`${n}_str`], v = j[n]; const val = (s === undefined || s === null || s === "") ? v : s; if (typeof val === "number") return val > 0 ? String(val) : ""; return typeof val === "string" && /^\d{1,30}$/.test(val) && /[1-9]/.test(val) ? val : ""; };
  const device_id = pick("device_id"), iid = pick("install_id");
  if (!device_id || !iid) throw new DownloadError("注册设备被服务拒绝，请稍后重试", { stage: "register", code: "REGISTRATION_REJECTED", attempts, retryable: false });
  return { device_id, iid, cdid };
}

const identityStore = createIdentityStore({
  cacheFile: path.join(CACHE_DIR, "device_identity.json"),
  legacyFiles: [path.join(CACHE_DIR, "search_identity.json")],
  register: registerFreshDevice,
});
export async function getDeviceIdentity(options = {}) { return identityStore.get(options); }
// Keep existing callers compatible while reusing the same valid identity.
export async function registerDevice(options = {}) { return getDeviceIdentity(options); }

const expand = (n, d = 0) => {
  if (d > 10) return n;
  if (typeof n === "string") { const s = n.trim(); if ((s.startsWith("{") && s.endsWith("}")) || (s.startsWith("[") && s.endsWith("]"))) { try { return expand(JSON.parse(s), d + 1); } catch { return n; } } return n; }
  if (Array.isArray(n)) return n.map(v => expand(v, d + 1));
  if (n && typeof n === "object") { const o = {}; for (const [k, v] of Object.entries(n)) o[k] = expand(v, d + 1); return o; }
  return n;
};

export async function getEpisodeList(seriesId, { signal } = {}) {
  const identity = await getDeviceIdentity({ signal });
  const host = PLAYBACK_HOSTS[hostIdx++ % PLAYBACK_HOSTS.length];
  const rt = Date.now(), kh = Math.floor(rt / 1000);
  const query = pyEnc({ ...DETAIL_DEVICE, ...identity, ts: String(kh), _rticket: String(rt) });
  const body = gzipSync(Buffer.from(JSON.stringify({ biz_param: DETAIL_BIZ, dr_scene: "preload", series_id: String(seriesId) })));
  const sig = signPlayer({ query, body, ts: kh });
  const { value: j, attempts } = await requestWithRetry(`https://${host}${DETAIL_PATH}?${query}`, {
    method: "POST",
    headers: {
      "User-Agent": PLAYBACK_UA, Accept: "application/json; charset=utf-8,application/x-protobuf",
      "x-ss-req-ticket": sig["x-ss-req-ticket"], "sdk-version": "2", "x-xs-from-web": "0",
      "passport-sdk-version": "5051452", "x-ss-dp": "8662", "x-khronos": sig["x-khronos"],
      "x-ladon": sig["x-ladon"], "x-argus": sig["x-argus"], "x-tt-dt": "",
      "x-tt-store-region": "cn", "x-tt-store-region-src": "did",
      "Content-Type": "application/json; charset=UTF-8", "Content-Encoding": "gzip", "x-ss-stub": sig["x-ss-stub"],
    },
    body, signal,
  }, { stage: "series", timeoutMs: 30000 });
  if (j.code !== 0) throw new DownloadError(`获取剧集失败：服务返回 code=${j.code}`, { stage: "series", code: String(j.code), attempts, retryable: false });
  const sid = Object.keys(j.data || {})[0];
  const videoData = j.data?.[sid]?.video_data;
  if (!videoData || !Array.isArray(videoData.video_list)) throw new DownloadError("获取剧集失败：服务器未返回有效列表", { stage: "series", code: "INVALID_RESPONSE", attempts, retryable: false });
  return videoData;
}

export async function getStreams(vid, { signal } = {}) {
  const identity = await getDeviceIdentity({ signal });
  const host = PLAYBACK_HOSTS[hostIdx++ % PLAYBACK_HOSTS.length];
  const rt = Date.now(), kh = Math.floor(rt / 1000);
  const query = pyEnc({ ...TAB_DEVICE, ...identity, ...TAB_VALUES, video_id: vid, ts: String(kh), _rticket: String(rt) });
  const sig = signPlayer({ query, body: null, ts: kh });
  const { value: json, attempts } = await requestWithRetry(`https://${host}${VIDEO_TAB_PATH}?${query}`, {
    method: "GET",
    headers: {
      "User-Agent": PLAYBACK_UA, Accept: "application/json; charset=utf-8,application/x-protobuf",
      "x-ss-req-ticket": sig["x-ss-req-ticket"], "sdk-version": "2", "x-xs-from-web": "0",
      "passport-sdk-version": "5051452", "x-ss-dp": "8662", "x-khronos": sig["x-khronos"],
      "x-ladon": sig["x-ladon"], "x-argus": sig["x-argus"], "x-tt-dt": "",
      "x-tt-store-region": "cn", "x-tt-store-region-src": "did", "x-tt-request-tag": "t=0;n=0",
    },
    signal,
  }, { stage: "streams", timeoutMs: 20000 });
  if (json.code != null && json.code !== 0) throw new DownloadError(`获取视频信息失败：服务返回 code=${json.code}`, { stage: "streams", code: String(json.code), attempts, retryable: false });
  const full = expand(json);
  const streams = [];
  const walk = (n) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (n.video_list && Array.isArray(n.video_list)) {
      for (const it of n.video_list) {
        const m = it.video_meta || {}, e = it.encrypt_info || {};
        if (!it.main_url) continue;
        streams.push({
          url: it.main_url, backup: it.backup_url,
          def: m.definition, w: m.vwidth, h: m.vheight, codec: m.codec_type,
          size: m.size, bitrate: m.bitrate, qt: it.quality_type,
          encrypt: e.encrypt, spade_a: e.spade_a, method: e.encryption_method,
        });
      }
    }
    for (const [k, v] of Object.entries(n)) if (k !== "video_list") walk(v);
  };
  walk(full);
  streams.sort((a, b) => (a.qt ?? 99) - (b.qt ?? 99));
  return streams;
}

export async function downloadOne(vid, dest, opts = {}) {
  const prefer = opts.prefer || "1080p";
  opts.signal?.throwIfAborted();
  const streams = await getStreams(vid, { signal: opts.signal });
  if (!streams.length) throw new DownloadError("服务未返回可用视频流", { stage: "streams", code: "NO_STREAM", attempts: 1, retryable: false });
  const pick = streams.find(s => s.def === prefer) || streams[0];
  const { value: enc } = await requestWithRetry(pick.url, { headers: { "User-Agent": PLAYBACK_UA }, signal: opts.signal }, { stage: "download", timeoutMs: 180000, read: "buffer", backupUrl: pick.backup });
  let out = enc, decInfo = "未加密";
  try {
  if (pick.encrypt && pick.spade_a) {
    const keyHex = deriveSpadeKeyHex(pick.spade_a);
    if (!keyHex) throw new Error("spade_a 派生失败");
    const res = decryptCencMp4(enc, keyHex);
    out = res.out;
    decInfo = `解密 ${res.decrypted}/${res.sampleCount} 样本`;
  }
  } catch (error) { throw new DownloadError("视频处理失败：" + redactError(error.message), { stage: "decrypt", code: "DECRYPT_FAILED", attempts: 1, retryable: false }); }
  opts.signal?.throwIfAborted();
  const temp = dest + "." + crypto.randomUUID() + ".part";
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(temp, out);
    opts.signal?.throwIfAborted();
    fs.renameSync(temp, dest);
  } catch (error) {
    opts.signal?.throwIfAborted();
    throw new DownloadError("保存文件失败：" + redactError(error.message), { stage: "write", code: error.code || "WRITE_FAILED", attempts: 1, retryable: false });
  } finally {
    try { fs.unlinkSync(temp); } catch {}
  }
  return { def: pick.def, w: pick.w, h: pick.h, codec: pick.codec, size: out.length, encSize: enc.length, decInfo };
}

// ---- CLI（仅直接运行时执行，被 import 时不触发）----
const isMain = process.argv[1] && /hgdl(\.mjs)?$/.test(process.argv[1]);
const mode = isMain ? process.argv[2] : null;
if (mode === "list") {
  const sid = process.argv[3];
  const vd = await getEpisodeList(sid);
  const eps = (vd.video_list || []).map(v => ({ vid: v.vid, idx: v.vid_index, dur: v.duration }));
  console.log(`《${vd.series_title}》 ${eps.length} 集`);
  fs.writeFileSync(`out/eps_${sid}.json`, JSON.stringify({ sid, title: vd.series_title, episodes: eps }, null, 2));
  console.log(`已保存 out/eps_${sid}.json`);
} else if (mode === "one") {
  const vid = process.argv[3];
  const out = process.argv[4] || `out/dl3/${vid}.mp4`;
  console.log("下载", vid);
  const r = await downloadOne(vid, out);
  console.log(`✓ ${r.def} ${r.w}x${r.h} ${r.codec}  ${(r.size / 1048576).toFixed(2)}MB (加密 ${(r.encSize / 1048576).toFixed(2)}MB, ${r.decInfo})`);
  console.log("输出:", out);
} else if (mode === "batch") {
  const sid = process.argv[3];
  const limit = Number(process.argv[4] || 3);
  const epsFile = `out/eps_${sid}.json`;
  if (!fs.existsSync(epsFile)) { console.log("先跑 list"); process.exit(1); }
  const { title, episodes } = JSON.parse(fs.readFileSync(epsFile, "utf8"));
  const dir = path.join("out", "final", title.replace(/[\\/:*?"<>|]/g, "_"));
  fs.mkdirSync(dir, { recursive: true });
  console.log(`《${title}》 ${episodes.length} 集，本次 ${limit} 集`);
  let ok = 0, fail = 0;
  for (const ep of episodes.slice(0, limit)) {
    const dest = path.join(dir, `${String(ep.idx).padStart(3, "0")}.mp4`);
    if (fs.existsSync(dest)) { console.log(`  [${ep.idx}] 跳过（已存在）`); continue; }
    try {
      const r = await downloadOne(ep.vid, dest);
      console.log(`  [${ep.idx}] ✓ ${r.def} ${r.w}x${r.h} ${(r.size / 1048576).toFixed(2)}MB  ${r.decInfo}`);
      ok++;
    } catch (e) {
      console.log(`  [${ep.idx}] ✗ ${e.message}`);
      fail++;
    }
    await sleep(1600);
  }
  console.log(`\n完成: 成功 ${ok} 失败 ${fail}`);
  console.log("目录:", dir);
}

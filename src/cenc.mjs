// cenc.mjs —— CENC-AES-128-CTR 解密 + MP4 重建（Node 原生 crypto 版）
import crypto from "node:crypto";
import fs from "node:fs";

// ---------- base64 ----------
function avBase64Decode(s) {
  let t = String(s).trim();
  const pad = t.length % 4;
  if (pad === 2) t += "==";
  else if (pad === 3) t += "=";
  return Buffer.from(t.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

// ---------- spade_a -> key ----------
export function deriveSpadeKeyHex(spadeA) {
  if (!spadeA) return null;
  const buf = avBase64Decode(spadeA);
  const L = buf.length;
  if (L < 3) return null;
  const key0 = buf[0] ^ buf[1] ^ buf[2];
  const x27 = key0 - 0x30;
  const w22 = L - key0 + 0x2f;
  if (x27 < 2 || w22 < 2 || w22 > L - 1) return null;
  const x21 = Buffer.from(buf.subarray(1, 1 + w22));
  let w11 = 0x55, w12 = 0xfa;
  const w10 = 0xeb;
  for (let i = 0; i < x21.length; i++) {
    const w13 = x21[i];
    let pc = 0, tmp = i;
    while (tmp) { pc += tmp & 1; tmp >>= 1; }
    const w14 = (i & 1) === 0 ? w12 : w11;
    if ((i & 1) === 1) w11 = w13; else w12 = w13;
    x21[i] = (((w10 - pc) & 0xff) + (w14 ^ x21[i])) & 0xff;
  }
  const c0 = x21[0];
  let hval;
  if (c0 >= 0x30 && c0 <= 0x39) hval = c0 - 0x30;
  else if (c0 >= 0x61 && c0 <= 0x7a) hval = c0 - 0x57;
  else return null;
  const w9 = w22 - hval;
  if (w9 < 2) return null;
  let hex = "";
  const end = Math.min(x21.length, w9);
  for (let i = 1; i < end; i++) hex += String.fromCharCode(x21[i]);
  if (hex.length !== 32 || !/^[0-9a-f]{32}$/i.test(hex)) return null;
  return hex.toLowerCase();
}

// ---------- MP4 box ----------
const rU32 = (b, o) => b.readUInt32BE(o);
const wU32 = (b, o, v) => b.writeUInt32BE(v >>> 0, o);
const tag = (b, o) => b.subarray(o, o + 4).toString("latin1");
const rU64 = (b, o) => Number(b.readBigUInt64BE(o));

function parseBoxes(buf, start, end) {
  const out = [];
  let off = start;
  while (off + 8 <= end) {
    let size = rU32(buf, off);
    const typ = tag(buf, off + 4);
    let hdr = 8;
    if (size === 1) { if (off + 16 > end) break; size = rU64(buf, off + 8); hdr = 16; }
    else if (size === 0) size = end - off;
    if (size < hdr || off + size > end) break;
    let children = null;
    if (["moov", "trak", "mdia", "minf", "stbl", "edts", "dinf", "udta", "meta"].includes(typ)) {
      children = parseBoxes(buf, off + hdr, off + size);
    }
    out.push({ typ, off, size, hdr, children });
    off += size;
  }
  return out;
}

function* walkBoxes(boxes) {
  for (const b of boxes) { yield b; if (b.children) yield* walkBoxes(b.children); }
}

// ---------- 重建 moov ----------
function rebuildMoov(buf, moovSize, top) {
  const moov = top.find(b => b.typ === "moov");
  if (!moov) throw new Error("无 moov");

  const clone = (b) => ({ typ: b.typ, off: b.off, size: b.size, hdr: b.hdr, children: b.children ? b.children.map(clone) : null });
  const prune = (b) => {
    if (b.children) {
      b.children = b.children.filter(c => !["senc", "saio", "saiz", "sgpd", "sbgp"].includes(c.typ)).map(prune);
    }
    return b;
  };
  const tree = prune(clone(moov));

  const patches = {};
  for (const b of walkBoxes([tree])) {
    if (b.typ !== "stsd") continue;
    const content = b.off + 8;
    const count = rU32(buf, content + 4);
    let p = content + 8;
    const entries = [];
    for (let i = 0; i < count; i++) {
      const esize = rU32(buf, p);
      const etyp = tag(buf, p + 4);
      if (etyp === "encv" || etyp === "enca") {
        const newType = etyp === "encv" ? "hvc1" : "mp4a";
        const hdrSize = etyp === "encv" ? 78 : 28;
        const entry = Buffer.alloc(8 + hdrSize);
        entry.write(newType, 4, "latin1");
        buf.copy(entry, 8, p + 8, p + 8 + hdrSize);
        // 保留 sinf 之外的子 box
        const extras = [];
        let q = p + 8 + hdrSize;
        while (q + 8 <= p + esize) {
          let s2 = rU32(buf, q);
          const t2 = tag(buf, q + 4);
          if (s2 === 1) s2 = rU64(buf, q + 8);
          else if (s2 === 0) s2 = p + esize - q;
          if (s2 < 8 || q + s2 > p + esize) break;
          if (t2 !== "sinf") extras.push(buf.subarray(q, q + s2));
          q += s2;
        }
        const full = Buffer.concat([entry, ...extras]);
        wU32(full, 0, full.length);
        entries.push(full);
      } else {
        entries.push(buf.subarray(p, p + esize));
      }
      p += esize;
    }
    const stsdHdr = Buffer.from(buf.subarray(b.off, content + 8));
    wU32(stsdHdr, 12, entries.length);
    const fullStsd = Buffer.concat([stsdHdr, ...entries]);
    wU32(fullStsd, 0, fullStsd.length);
    patches[b.off] = fullStsd;
  }

  const serialize = (b) => {
    if (!b.children) return patches[b.off] || buf.subarray(b.off, b.off + b.size);
    const body = Buffer.concat(b.children.map(serialize));
    const hdrb = Buffer.from(buf.subarray(b.off, b.off + b.hdr));
    wU32(hdrb, 0, b.hdr + body.length);
    return Buffer.concat([hdrb, body]);
  };

  const first = serialize(tree);
  const delta = moovSize - first.length;
  // 修 stco/co64 偏移
  for (const b of walkBoxes([tree])) {
    if (b.typ === "stco") {
      const nc = rU32(buf, b.off + 12);
      for (let i = 0; i < nc; i++) {
        const o = b.off + 16 + i * 4;
        const v = rU32(buf, o);
        if (v >= delta) wU32(buf, o, v - delta);
      }
    } else if (b.typ === "co64") {
      const nc = rU32(buf, b.off + 12);
      for (let i = 0; i < nc; i++) {
        const o = b.off + 16 + i * 8;
        const v = rU64(buf, o);
        if (v >= delta) buf.writeBigUInt64BE(BigInt(v - delta), o);
      }
    }
  }
  return serialize(tree);
}

// ---------- 主解密 ----------
export function decryptCencMp4(input, keyHex) {
  const data = Buffer.from(input);
  const total = data.length;
  if (!keyHex || keyHex.length !== 32) return data;
  const key = Buffer.from(keyHex, "hex");

  const top = parseBoxes(data, 0, total);
  const moov = top.find(b => b.typ === "moov");
  if (!moov) throw new Error("缺 moov");

  const getBox = (boxes, t) => (boxes || []).find(b => b.typ === t);
  const stbls = [...walkBoxes(top)].filter(b => b.typ === "stbl");

  let sampleCount = 0, decrypted = 0;
  for (const stbl of stbls) {
    const stsz = getBox(stbl.children, "stsz");
    const stco = getBox(stbl.children, "stco") || getBox(stbl.children, "co64");
    const stsc = getBox(stbl.children, "stsc");
    const senc = getBox(stbl.children, "senc");
    if (!stsz || !stco || !stsc) continue;
    const isCo64 = stco.typ === "co64";

    const fixedSize = rU32(data, stsz.off + 12);
    const n = rU32(data, stsz.off + 16);
    const nc = rU32(data, stco.off + 12);
    const ns = rU32(data, stsc.off + 12);
    const sc = senc ? rU32(data, senc.off + 12) : 0;

    let si = 0, stscIdx = 0;
    for (let ci = 0; ci < nc; ci++) {
      while (stscIdx + 1 < ns && (ci + 1) >= rU32(data, stsc.off + 16 + (stscIdx + 1) * 12)) stscIdx++;
      const spc = rU32(data, stsc.off + 20 + stscIdx * 12) || 1;
      let off = isCo64 ? rU64(data, stco.off + 16 + ci * 8) : rU32(data, stco.off + 16 + ci * 4);
      for (let s = 0; s < spc; s++) {
        if (si >= n || (senc && si >= sc)) break;
        const sz = fixedSize === 0 ? rU32(data, stsz.off + 20 + si * 4) : fixedSize;
        if (sz > 0 && off + sz <= total && senc) {
          // IV: 8 字节 -> 16 字节 counter
          const ivOff = senc.off + 16 + si * 8;
          const counter = Buffer.alloc(16);
          data.copy(counter, 0, ivOff, ivOff + 8);
          const dc = crypto.createDecipheriv("aes-128-ctr", key, counter);
          dc.setAutoPadding(false);
          const plain = Buffer.concat([dc.update(data.subarray(off, off + sz)), dc.final()]);
          plain.copy(data, off);
          decrypted++;
        }
        off += sz; si++;
        sampleCount++;
      }
    }
  }

  const newMoov = rebuildMoov(data, moov.size, top);
  const parts = [];
  let off = 0;
  while (off + 8 <= total) {
    let size = rU32(data, off);
    const typ = tag(data, off + 4);
    if (size === 1) size = rU64(data, off + 8);
    else if (size === 0) size = total - off;
    if (size < 8 || off + size > total) break;
    parts.push(typ === "moov" ? newMoov : data.subarray(off, off + size));
    off += size;
  }
  return { out: Buffer.concat(parts), sampleCount, decrypted };
}

// CLI 测试
if (process.argv[1] && process.argv[1].endsWith("cenc.mjs")) {
  const [, , inFile, keyHex, outFile] = process.argv;
  if (!inFile || !keyHex) { console.log("用法: node cenc.mjs <in.mp4> <keyHex> [out.mp4]"); process.exit(1); }
  const data = fs.readFileSync(inFile);
  console.log("输入:", data.length, "字节  key:", keyHex);
  const t0 = Date.now();
  const { out, sampleCount, decrypted } = decryptCencMp4(data, keyHex);
  console.log(`样本 ${sampleCount}, 解密 ${decrypted}, 耗时 ${Date.now() - t0}ms`);
  console.log("输出:", out.length, "字节");
  fs.writeFileSync(outFile || "out_dec.mp4", out);
  console.log("已保存:", outFile || "out_dec.mp4");
}

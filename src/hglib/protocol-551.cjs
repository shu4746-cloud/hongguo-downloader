// 551 版请求签名（本仓库自有实现）。
// 协议语义：x-argus 对「最终 query + 实际发送字节」做摘要后封包，x-ladon 对时间戳族做置换；
// 两者的常量与字段编号来自对官方客户端公开行为的观察，属互操作事实，不含任何用户凭据。
const crypto = require('node:crypto');
const sm3 = require('./sm3.cjs');

const AID_DEFAULT = 1967n;
const LICENSE_DEFAULT = 1611921764n;
const ARGUS_KEY = Buffer.from('fc78e0a9657a0c748ce51559903ccf03510e51d3cff232d71343e88a321c5304', 'hex');
const ARGUS_AES_KEY = Buffer.from('d31e3718288a1027baab59f146a09a9c', 'hex');
const ARGUS_AES_IV = Buffer.from('ea180a0336ed352fcd24e4d50018ae54', 'hex');
const FRAME_HEAD = Buffer.from('f2f7fcfff2f7fcff', 'hex');
const FRAME_TAIL = Buffer.from('eafb2cfe8568519154', 'hex');
const OUTPUT_TAG = Buffer.from([0xf2, 0x81]);
const SIMON_C = 0x3dc94c3a046d678bn;

const mask64 = value => BigInt.asUintN(64, value);
const rotl = (value, bits) => mask64((mask64(value) << BigInt(bits)) | (mask64(value) >> BigInt(64 - bits)));
const rotr = (value, bits) => rotl(value, 64 - bits);
const asBig = value => (typeof value === 'bigint' ? value : BigInt(value));
const writeU64 = value => {
    const out = Buffer.alloc(8);
    out.writeBigUInt64LE(mask64(value));
    return out;
};

// ---- 变长整数与消息写入 ----
function encodeVarint(input) {
    let value = BigInt.asUintN(32, asBig(input));
    const out = [];
    while (value >= 128n) {
        out.push(Number(value & 127n) | 128);
        value >>= 7n;
    }
    out.push(Number(value));
    return Buffer.from(out);
}

class Message {
    constructor() { this.chunks = []; }
    int(field, value) {
        this.chunks.push(encodeVarint(BigInt(field) * 8n), encodeVarint(value));
        return this;
    }
    blob(field, bytes) {
        const payload = Buffer.from(bytes);
        this.chunks.push(encodeVarint(BigInt(field) * 8n + 2n), encodeVarint(payload.length), payload);
        return this;
    }
    text(field, value) { return this.blob(field, Buffer.from(value, 'utf8')); }
    nested(field, message) { return this.blob(field, message.bytes()); }
    bytes() { return Buffer.concat(this.chunks); }
}

// ---- 查询串读取 ----
function queryEntries(query) {
    const unescape = value => {
        try { return decodeURIComponent(String(value).split('+').join(' ')); } catch { return String(value); }
    };
    const map = new Map();
    for (const pair of String(query || '').split('&')) {
        if (!pair) continue;
        const cut = pair.indexOf('=');
        const key = unescape(cut < 0 ? pair : pair.slice(0, cut));
        if (!map.has(key)) map.set(key, unescape(cut < 0 ? '' : pair.slice(cut + 1)));
    }
    return map;
}

// ---- Simon 分组密码（64 位字，72 轮密钥）----
function simonRounds(baseKey) {
    const schedule = baseKey.map(word => mask64(asBig(word)));
    for (let round = 4; round < 72; round++) {
        let mixed = rotr(schedule[round - 1], 3) ^ schedule[round - 3];
        mixed ^= rotr(mixed, 1);
        const constant = (SIMON_C >> BigInt((round - 4) % 62)) & 1n;
        schedule.push(mask64(~schedule[round - 4] ^ mixed ^ constant ^ 3n));
    }
    return schedule;
}

function simonEncryptBlock(left, right, schedule) {
    let lo = mask64(asBig(left));
    let hi = mask64(asBig(right));
    for (const key of schedule) {
        const next = mask64(lo ^ (rotl(hi, 1) & rotl(hi, 8)) ^ rotl(hi, 2) ^ key);
        lo = hi;
        hi = next;
    }
    return [lo, hi];
}

function padTo16(input) {
    const pad = 16 - (input.length % 16);
    return Buffer.concat([input, Buffer.alloc(pad, pad)]);
}

function argusDigest(source) {
    return sm3(source).subarray(0, 6);
}

function bodyDigest(stubHex) {
    if (!stubHex) return argusDigest(Buffer.alloc(16));
    const raw = /^(?:[a-f\d]{2})+$/i.test(stubHex) ? Buffer.from(stubHex, 'hex') : Buffer.alloc(0);
    return argusDigest(raw);
}

// ---- x-argus ----
function signArgus({ query, stubHex, ts, aid, licenseId, deviceId, installId, randField }) {
    if (typeof query !== 'string' || typeof stubHex !== 'string'
        || typeof deviceId !== 'string' || typeof installId !== 'string') {
        throw new TypeError('签名参数类型不符');
    }
    const params = queryEntries(query);
    const beacon = new Message()
        .int(1, 1077940818).int(2, 2).int(3, randField)
        .text(4, String(asBig(aid) === 0n ? AID_DEFAULT : asBig(aid)))
        .text(5, deviceId)
        .text(6, String(asBig(licenseId) === 0n ? LICENSE_DEFAULT : asBig(licenseId)))
        .text(7, params.get('version_name') || '')
        .text(8, 'v04.04.05-ov-android')
        .int(9, 134744640).blob(10, Buffer.alloc(8)).int(11, 0).int(12, asBig(ts) << 1n)
        .blob(13, bodyDigest(stubHex))
        .blob(14, argusDigest(Buffer.from(query, 'utf8')))
        .nested(15, new Message().int(1, 1).int(2, 1).int(3, 1).int(7, 0xc792eccc))
        .text(16, installId).text(20, 'none').int(21, 738)
        .nested(23, new Message().text(1, 'NX551J').int(2, 8196).int(4, 0x80e0d800))
        .int(25, 2);
    const plain = padTo16(beacon.bytes());
    const schedule = simonRounds(Array.from({ length: 4 }, (_, i) => ARGUS_KEY.readBigUInt64LE(i * 8)));
    const sealed = [];
    for (let at = 0; at < plain.length; at += 16) {
        const [lo, hi] = simonEncryptBlock(plain.readBigUInt64LE(at), plain.readBigUInt64LE(at + 8), schedule);
        sealed.push(writeU64(lo), writeU64(hi));
    }
    const framed = Buffer.concat([FRAME_HEAD, ...sealed, FRAME_TAIL]);
    for (let i = 8; i < framed.length; i++) framed[i] ^= FRAME_HEAD[i % 8];
    const outward = padTo16(Buffer.concat([framed.reverse(), Buffer.from('ao', 'ascii')]));
    const cipher = crypto.createCipheriv('aes-128-cbc', ARGUS_AES_KEY, ARGUS_AES_IV);
    cipher.setAutoPadding(false);
    return Buffer.concat([OUTPUT_TAG, cipher.update(outward), cipher.final()]).toString('base64');
}

// ---- x-ladon ----
function ladonTable(randomBytes, aidText) {
    const seed = crypto.createHash('md5')
        .update(Buffer.concat([randomBytes, Buffer.from(aidText, 'utf8')]))
        .digest('hex');
    const ascii = Buffer.from(seed, 'ascii');
    const state = Array.from({ length: 4 }, (_, i) => ascii.readBigUInt64LE(i * 8));
    const rows = [state[0]];
    const fifo = state.slice(2);
    let carry = state[0];
    let cursor = state[1];
    for (let step = 0; step < 34; step++) {
        let next = mask64(rotr(cursor, 8) + carry) ^ BigInt(step);
        fifo.push(next);
        next ^= rotl(carry, 3);
        rows.push(mask64(next));
        carry = mask64(next);
        cursor = fifo.shift();
    }
    return rows;
}

function signLadon({ ts, licenseId, aid, randomBytes }) {
    if (!Buffer.isBuffer(randomBytes) || randomBytes.length !== 4) throw new TypeError('x-ladon 需要 4 字节随机数');
    const aidText = asBig(aid).toString();
    const rows = ladonTable(randomBytes, aidText);
    const text = padTo16(Buffer.from(`${asBig(ts)}-${asBig(licenseId)}-${aidText}`, 'ascii'));
    const sealed = Buffer.alloc(text.length);
    for (let at = 0; at < text.length; at += 16) {
        let left = text.readBigUInt64LE(at);
        let right = text.readBigUInt64LE(at + 8);
        for (let step = 0; step < 34; step++) {
            const nextRight = mask64(rows[step] ^ mask64(left + rotr(right, 8)));
            left = mask64(nextRight ^ rotl(left, 3));
            right = nextRight;
        }
        sealed.writeBigUInt64LE(mask64(left), at);
        sealed.writeBigUInt64LE(mask64(right), at + 8);
    }
    return Buffer.concat([randomBytes, sealed]).toString('base64');
}

// ---- 对外入口：一次产出三枚头 ----
function signPlayer({ query, body = null, ts, randField, ladonRandom }) {
    if (typeof query !== 'string' || (body !== null && !Buffer.isBuffer(body))) {
        throw new TypeError('需要最终 query 字符串与原始 Buffer 请求体');
    }
    const params = queryEntries(query);
    const rawAid = params.get('aid');
    let aid = AID_DEFAULT;
    if (/^[+-]?\d+$/.test(rawAid || '')) {
        const candidate = BigInt(rawAid);
        if (candidate >= -(1n << 63n) && candidate < 1n << 63n) aid = candidate;
    }
    const timestamp = asBig(ts);
    const stub = body && body.length ? crypto.createHash('md5').update(body).digest('hex') : '';
    const field = randField === undefined ? crypto.randomBytes(4).readInt32LE() : randField;
    const ladonSeed = ladonRandom === undefined ? crypto.randomBytes(4) : ladonRandom;
    const headers = {
        'x-ss-req-ticket': String(timestamp * 1000n),
        'x-khronos': String(timestamp),
        'x-ladon': signLadon({ ts: timestamp, licenseId: LICENSE_DEFAULT, aid, randomBytes: ladonSeed }),
        'x-argus': signArgus({
            query, stubHex: stub, ts: timestamp, aid, licenseId: LICENSE_DEFAULT,
            deviceId: params.get('device_id') || '', installId: '', randField: field,
        }),
    };
    if (stub) headers['x-ss-stub'] = stub;
    return headers;
}

module.exports = { signPlayer, signArgus, signLadon, Message, simonRounds, simonEncryptBlock, queryEntries };

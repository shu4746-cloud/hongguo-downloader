// 注册报文封装（本仓库自有实现）。
// 协议语义：明文 JSON 先 gzip，前置其 SHA-512 摘要，用「随机数派生密钥」做 AES-128-CBC 加密，
// 外面再加 6 字节标记与 32 字节随机前缀。所有常量均为协议格式参数，不含用户凭据。
const crypto = require('node:crypto');
const { gzipSync } = require('node:zlib');

const ENVELOPE_TAG = Buffer.from('746305100000', 'hex');
const KDF_SALT = Buffer.from(
    '4dd4c2e6b83162090e52b3c7a6733ba41cb2462b829ab58a196b39db57177524f49baf7f08e8d68d26a72e37c1a95a2f1f05a51892aef2949732b62a38aadd58',
    'hex',
);

const digest = data => crypto.createHash('sha512').update(data).digest();

/** 由 32 字节随机数派生 AES 密钥与 IV：先摘要随机数，再与盐拼接摘要。 */
function deriveSession(randomBytes) {
    const mixed = digest(Buffer.concat([digest(randomBytes), KDF_SALT]));
    return { key: mixed.subarray(0, 16), iv: mixed.subarray(16, 32) };
}

/** 把 ss_app_log 报文封成可发送的二进制体。 */
function sealRegisterPayload({ header, genTime, randomBytes }) {
    const random = Buffer.isBuffer(randomBytes) && randomBytes.length === 32
        ? randomBytes : crypto.randomBytes(32);
    const plain = gzipSync(Buffer.from(JSON.stringify({ magic_tag: 'ss_app_log', header, _gen_time: genTime })));
    const { key, iv } = deriveSession(random);
    const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
    const sealed = Buffer.concat([cipher.update(Buffer.concat([digest(plain), plain])), cipher.final()]);
    return { data: Buffer.concat([ENVELOPE_TAG, random, sealed]), random };
}

module.exports = { sealRegisterPayload, deriveSession, KDF_SALT, ENVELOPE_TAG };

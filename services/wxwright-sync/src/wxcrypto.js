// WXBizMsgCrypt: WeChat third-party platform message encryption / signature.
// Zero dependencies, Node >= 18 built-ins only.
//
// Algorithm (per WeChat official spec):
//   AES-256-CBC, key = Base64Decode(encodingAesKey + '='), iv = key[0..16)
//   plaintext = 16 random bytes + 4-byte big-endian message length + message + appId
//   PKCS7 padding with block size 32 (not the AES block size 16)
//   msgSignature = sha1(sort(token, timestamp, nonce, encrypt).join(''))

import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const BLOCK_SIZE = 32;

function pkcs7Pad(buf) {
  const padLen = BLOCK_SIZE - (buf.length % BLOCK_SIZE);
  const pad = Buffer.alloc(padLen, padLen);
  return Buffer.concat([buf, pad]);
}

function pkcs7Unpad(buf) {
  if (buf.length === 0) throw new Error('WxCrypto: empty plaintext');
  const padLen = buf[buf.length - 1];
  if (padLen < 1 || padLen > BLOCK_SIZE || padLen > buf.length) {
    throw new Error('WxCrypto: invalid PKCS7 padding');
  }
  for (let i = buf.length - padLen; i < buf.length; i++) {
    if (buf[i] !== padLen) throw new Error('WxCrypto: invalid PKCS7 padding');
  }
  return buf.subarray(0, buf.length - padLen);
}

export class WxCrypto {
  /**
   * @param {string} token message verification token (COMPONENT_TOKEN)
   * @param {string} encodingAesKey 43-char EncodingAESKey
   * @param {string} appId component appid embedded in encrypted payloads
   */
  constructor(token, encodingAesKey, appId) {
    if (!token || typeof token !== 'string') throw new Error('WxCrypto: token is required');
    if (!encodingAesKey || typeof encodingAesKey !== 'string') {
      throw new Error('WxCrypto: encodingAesKey is required');
    }
    if (!appId || typeof appId !== 'string') throw new Error('WxCrypto: appId is required');
    this.token = token;
    this.appId = appId;
    this.key = Buffer.from(encodingAesKey + '=', 'base64');
    if (this.key.length !== 32) {
      throw new Error('WxCrypto: encodingAesKey must decode to 32 bytes (43-char key)');
    }
    this.iv = this.key.subarray(0, 16);
  }

  #signature(timestamp, nonce, encrypt) {
    const joined = [this.token, String(timestamp), String(nonce), encrypt].sort().join('');
    return createHash('sha1').update(joined, 'utf8').digest('hex');
  }

  /**
   * Verify msg_signature for an encrypted payload.
   * @returns {boolean}
   */
  verifySignature(msgSignature, timestamp, nonce, encrypt) {
    if (!msgSignature || !encrypt) return false;
    const expected = this.#signature(timestamp, nonce, encrypt);
    const a = Buffer.from(String(msgSignature), 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  /**
   * Decrypt a base64 ciphertext from WeChat.
   * @param {string} encryptedBase64
   * @returns {{ message: string, appId: string }} message is the XML string;
   *   appId is the appid embedded in the payload (caller should check it
   *   against the expected component appid).
   */
  decrypt(encryptedBase64) {
    if (!encryptedBase64 || typeof encryptedBase64 !== 'string') {
      throw new Error('WxCrypto: encrypted payload is required');
    }
    const cipherText = Buffer.from(encryptedBase64, 'base64');
    const decipher = createDecipheriv('aes-256-cbc', this.key, this.iv);
    decipher.setAutoPadding(false);
    const padded = Buffer.concat([decipher.update(cipherText), decipher.final()]);
    const plain = pkcs7Unpad(padded);
    if (plain.length < 20) throw new Error('WxCrypto: plaintext too short');
    const msgLen = plain.readUInt32BE(16);
    const msgStart = 20;
    const msgEnd = msgStart + msgLen;
    if (msgEnd > plain.length) throw new Error('WxCrypto: message length out of bounds');
    const message = plain.subarray(msgStart, msgEnd).toString('utf8');
    const appId = plain.subarray(msgEnd).toString('utf8');
    return { message, appId };
  }

  /**
   * Encrypt a reply XML string.
   * @param {string} replyXml
   * @returns {{ encrypt: string, msgSignature: string, timeStamp: string, nonce: string }}
   */
  encrypt(replyXml) {
    if (typeof replyXml !== 'string') throw new Error('WxCrypto: replyXml must be a string');
    const msgBuf = Buffer.from(replyXml, 'utf8');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(msgBuf.length, 0);
    const plain = Buffer.concat([
      randomBytes(16),
      lenBuf,
      msgBuf,
      Buffer.from(this.appId, 'utf8'),
    ]);
    const cipher = createCipheriv('aes-256-cbc', this.key, this.iv);
    cipher.setAutoPadding(false);
    const cipherText = Buffer.concat([cipher.update(pkcs7Pad(plain)), cipher.final()]);
    const encrypt = cipherText.toString('base64');
    const timeStamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(8).toString('hex');
    const msgSignature = this.#signature(timeStamp, nonce, encrypt);
    return { encrypt, msgSignature, timeStamp, nonce };
  }
}

export default WxCrypto;

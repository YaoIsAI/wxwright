// secretbox.js - at-rest encryption for authorizer tokens (zero dependencies).
// Key = scrypt(ADMIN_PASSWORD, per-state random salt); AES-256-GCM per value.
// Changing ADMIN_PASSWORD invalidates old ciphertext by design: re-scan QR.

import crypto from 'node:crypto';

const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export function newSalt() {
  return crypto.randomBytes(16).toString('base64');
}

export function deriveKey(password, saltBase64) {
  return crypto.scryptSync(String(password), Buffer.from(String(saltBase64), 'base64'), 32, SCRYPT);
}

export function encryptString(key, plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ct: ct.toString('base64'),
  };
}

export function decryptString(key, box) {
  if (!box || !box.iv || !box.tag || !box.ct) throw new Error('密文结构不完整');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(box.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(box.ct, 'base64')), decipher.final()]).toString('utf8');
}

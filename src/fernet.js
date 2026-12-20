'use strict';

/**
 * Minimal Fernet (RFC-style) implementation using node:crypto.
 * Compatible with Python's `cryptography.fernet.Fernet` keys and tokens.
 * Per the Fernet spec (github.com/fernet/spec), the key is
 * base64url(Signing-key (16B) || Encryption-key (16B)) and
 * HMAC-SHA256(signing_key, Version||Timestamp||IV||Ciphertext) — HMAC over the
 * RAW body bytes, not the base64url encoding.
 *
 * Token layout: 0x80 | timestamp (8B BE) | IV (16B) | ciphertext | HMAC-SHA256 (32B),
 * all base64url-encoded.
 */

const crypto = require('node:crypto');
const config = require('./config');

const VERSION = 0x80;
const IV_LENGTH = 16;
const HMAC_LENGTH = 32;

function deriveKeys(key) {
  if (!key) return null;
  let raw;
  try {
    raw = Buffer.from(key, 'base64url');
  } catch {
    throw new Error('FERNET_KEY must be url-safe base64');
  }
  if (raw.length !== 32) {
    throw new Error('FERNET_KEY must decode to exactly 32 bytes');
  }
  // Spec order: Signing-key first, Encryption-key second.
  return { hmacKey: raw.subarray(0, 16), aesKey: raw.subarray(16, 32) };
}

let cached = null;
let cachedFor = null;

function getKeys() {
  if (!config.fernetKey) return null;
  if (cachedFor !== config.fernetKey) {
    cached = deriveKeys(config.fernetKey);
    cachedFor = config.fernetKey;
  }
  return cached;
}

function hmac(hmacKey, data) {
  return crypto.createHmac('sha256', hmacKey).update(data).digest();
}

function encrypt(plaintext) {
  const keys = getKeys();
  if (!keys) return null;
  const ts = Buffer.alloc(8);
  ts.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000)));
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv('aes-128-cbc', keys.aesKey, iv);
  const body = Buffer.concat([
    Buffer.from([VERSION]),
    ts,
    iv,
    cipher.update(Buffer.from(plaintext, 'utf8')),
    cipher.final(),
  ]);
  const tag = hmac(keys.hmacKey, body);
  return Buffer.concat([body, tag]).toString('base64url');
}

function decrypt(token) {
  const keys = getKeys();
  if (!keys) {
    const err = new Error('FERNET_KEY is not configured');
    err.status = 503;
    throw err;
  }
  let buf;
  try {
    buf = Buffer.from(String(token), 'base64url');
  } catch {
    const err = new Error('invalid encoded job_id');
    err.status = 400;
    throw err;
  }
  const minLen = 1 + 8 + IV_LENGTH + 16 + HMAC_LENGTH;
  if (buf.length < minLen || buf[0] !== VERSION) {
    const err = new Error('invalid encoded job_id');
    err.status = 400;
    throw err;
  }
  const body = buf.subarray(0, buf.length - HMAC_LENGTH);
  const tag = buf.subarray(buf.length - HMAC_LENGTH);
  const expected = hmac(keys.hmacKey, body);
  if (!crypto.timingSafeEqual(tag, expected)) {
    const err = new Error('invalid encoded job_id');
    err.status = 400;
    throw err;
  }
  const iv = body.subarray(9, 9 + IV_LENGTH);
  const data = body.subarray(9 + IV_LENGTH);
  try {
    const decipher = crypto.createDecipheriv('aes-128-cbc', keys.aesKey, iv);
    const plain = Buffer.concat([decipher.update(data), decipher.final()]);
    return plain.toString('utf8');
  } catch {
    const err = new Error('invalid encoded job_id');
    err.status = 400;
    throw err;
  }
}

function configured() {
  return Boolean(getKeys());
}

module.exports = { encrypt, decrypt, configured };

/**
 * Fernet ENCODE only (Web Crypto — runs on Node and Cloudflare Workers).
 *
 * Per the Fernet spec (github.com/fernet/spec):
 *   key  = base64url(Signing-key (16B) || Encryption-key (16B))
 *   tok  = base64url(0x80 | timestamp (8B BE) | IV (16B) | AES-128-CBC(pt) |
 *                    HMAC-SHA256(signing_key, raw-body))
 * HMAC is over the RAW body bytes, not the base64url encoding.
 *
 * There is deliberately NO decrypt in this codebase: /v1/decode was removed so
 * the server never hands plaintext job IDs back. Your client (Lua script)
 * decodes locally with its own copy of FERNET_KEY.
 */

import { httpError } from './errors.js';

const keyCache = new Map(); // fernetKey -> { hmacKey: CryptoKey, aesKey: CryptoKey }

export function bytesToBase64url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64urlToBytes(str) {
  const s = String(str);
  const padded = s + '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** SHA-256 hex helper for opaque storage indexes. */
async function sha256Hex(value) {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(value))),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Stable fingerprint of a raw Job ID; plaintext IDs never appear in KV keys. */
export async function fingerprintJobId(jobId) {
  return sha256Hex(String(jobId));
}

/** Composite index lets one Job ID have a separate record for each title. */
export async function fingerprintJobTitleFromJobHash(jobHash, title) {
  return sha256Hex(`${jobHash}:${String(title).trim().toLowerCase()}`);
}

export async function fingerprintJobTitle(jobId, title) {
  return fingerprintJobTitleFromJobHash(await fingerprintJobId(jobId), title);
}

async function getKeys(fernetKey) {
  let entry = keyCache.get(fernetKey);
  if (entry) return entry;

  const raw = base64urlToBytes(fernetKey);
  if (raw.length !== 32) {
    throw httpError(500, 'FERNET_KEY must be url-safe base64 of exactly 32 bytes');
  }
  // Spec order: Signing-key first, Encryption-key second.
  const hmacKey = await crypto.subtle.importKey(
    'raw', raw.subarray(0, 16), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const aesKey = await crypto.subtle.importKey(
    'raw', raw.subarray(16, 32), { name: 'AES-CBC' }, false, ['encrypt'],
  );
  entry = { hmacKey, aesKey };
  keyCache.set(fernetKey, entry);
  return entry;
}

/** Encrypt a plaintext job id (a) into an opaque Fernet token (b). */
export async function encryptFernet(plaintext, fernetKey) {
  if (!fernetKey) {
    throw httpError(503, 'FERNET_KEY is not configured');
  }
  const { hmacKey, aesKey } = await getKeys(fernetKey);

  const ts = new Uint8Array(8);
  new DataView(ts.buffer).setBigUint64(0, BigInt(Math.floor(Date.now() / 1000)));
  const iv = crypto.getRandomValues(new Uint8Array(16));

  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, aesKey, new TextEncoder().encode(plaintext)),
  );

  const body = new Uint8Array(1 + 8 + 16 + ciphertext.length);
  body[0] = 0x80;
  body.set(ts, 1);
  body.set(iv, 9);
  body.set(ciphertext, 25);

  const tag = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, body));

  const token = new Uint8Array(body.length + tag.length);
  token.set(body, 0);
  token.set(tag, body.length);
  return bytesToBase64url(token);
}

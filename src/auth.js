import { httpError } from './errors.js';

function normalize(header) {
  if (!header) return null;
  return header.startsWith('Bearer ') ? header.slice('Bearer '.length) : header;
}

function equalStrings(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Require the shared write token (same semantics as the original service:
 * `Authorization: Bearer <WRITE_TOKEN>`, `Bearer ` prefix optional).
 * If WRITE_TOKEN is not configured, every write is rejected.
 * Throws a 401 HTTP error on failure.
 */
export function assertToken(header, config) {
  const value = normalize(header);
  const expected = config.writeToken;
  if (!expected || !value || !equalStrings(value, expected)) {
    throw httpError(401, 'valid write token required');
  }
}

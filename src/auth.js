'use strict';

const crypto = require('node:crypto');
const config = require('./config');

/**
 * Require the shared write token (same semantics as the Python service:
 * `Authorization: Bearer <WRITE_TOKEN>`, with the `Bearer ` prefix optional).
 * If WRITE_TOKEN is not configured, every write is rejected.
 */
function checkToken(value) {
  const expected = config.writeToken;
  if (!expected || !value) {
    const err = new Error('valid write token required');
    err.status = 401;
    throw err;
  }
  const a = Buffer.from(String(value));
  const b = Buffer.from(expected);
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!ok) {
    const err = new Error('valid write token required');
    err.status = 401;
    throw err;
  }
}

/** Express middleware guarding write endpoints. */
function requireToken(req, res, next) {
  try {
    const header = req.get('authorization') || '';
    const value = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : header;
    checkToken(value || null);
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = { checkToken, requireToken };

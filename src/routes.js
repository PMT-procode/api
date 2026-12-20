'use strict';

const express = require('express');
const config = require('./config');
const store = require('./store');
const fernet = require('./fernet');
const { requireToken } = require('./auth');
const { validateReport } = require('./validate');

const router = express.Router();

function parseLimit(raw) {
  const limit = raw === undefined ? 100 : Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    const err = new Error('limit must be an integer in 1..1000');
    err.status = 400;
    throw err;
  }
  return limit;
}

function parseBool(raw) {
  if (raw === undefined) return false;
  return String(raw).toLowerCase() === 'true';
}

/** GET /health */
router.get('/health', (req, res) => {
  store.clean();
  res.json({ ok: true, jobs: store.jobs.size, ttl_seconds: config.ttlSeconds });
});

/** POST /v1/report — upsert a job report (token required). */
router.post('/v1/report', requireToken, (req, res, next) => {
  try {
    const report = validateReport(req.body);
    store.upsert(report.job_id, report);
    res.json({ ok: true, updated_at: store.jobs.get(report.job_id).updated_at });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /v1/jobs?event=&boss=&exclude=&limit=&encode=
 * Shared implementation behind /v1/jobs and /v1/fullmoon.
 */
function listJobs(req, res, next) {
  try {
    const { event, boss, exclude } = req.query;
    const limit = parseLimit(req.query.limit);
    const encode = parseBool(req.query.encode);

    store.clean();
    const needleEvent = event ? String(event).toLowerCase() : null;
    const needleBoss = boss ? String(boss).toLowerCase() : null;

    const out = [];
    for (const [jid, row] of store.jobs) {
      if (exclude !== undefined && jid === String(exclude)) continue;
      if (needleEvent && !row.events.some((e) => e.toLowerCase() === needleEvent)) continue;
      if (needleBoss && !row.bosses.some((b) => b.toLowerCase() === needleBoss)) continue;
      const item = { ...row };
      item.job_id = encode && fernet.configured() ? fernet.encrypt(jid) : jid;
      out.push(item);
    }

    out.sort((a, b) => {
      if (b.updated_at !== a.updated_at) return b.updated_at - a.updated_at;
      return b.players - a.players;
    });

    res.json({
      count: out.length,
      jobs: out.slice(0, limit),
      encoded: Boolean(encode && fernet.configured()),
    });
  } catch (err) {
    next(err);
  }
}

router.get('/v1/jobs', listJobs);

/** GET /v1/events — event -> number of reported jobs. */
router.get('/v1/events', (req, res) => {
  store.clean();
  const counts = {};
  for (const row of store.jobs.values()) {
    for (const event of row.events) counts[event] = (counts[event] || 0) + 1;
  }
  res.json({ count: store.jobs.size, events: counts, ttl_seconds: config.ttlSeconds });
});

/** GET /v1/bosses — boss -> number of reported jobs. */
router.get('/v1/bosses', (req, res) => {
  store.clean();
  const counts = {};
  for (const row of store.jobs.values()) {
    for (const b of row.bosses) counts[b] = (counts[b] || 0) + 1;
  }
  res.json({ count: store.jobs.size, bosses: counts });
});

/** GET /v1/fullmoon — shorthand for /v1/jobs?event=fullmoon. */
router.get('/v1/fullmoon', listJobsWithFullmoon);

function listJobsWithFullmoon(req, res, next) {
  req.query = { ...req.query, event: 'fullmoon' };
  listJobs(req, res, next);
}

/**
 * POST /v1/decode — decryption is private; requires the same write token.
 * Do not publish this endpoint to clients.
 */
router.post('/v1/decode', requireToken, (req, res, next) => {
  try {
    if (!fernet.configured()) {
      const err = new Error('FERNET_KEY is not configured');
      err.status = 503;
      throw err;
    }
    const payload = req.body || {};
    if (typeof payload.job_id !== 'string') {
      const err = new Error('invalid encoded job_id');
      err.status = 400;
      throw err;
    }
    res.json({ job_id: fernet.decrypt(payload.job_id) });
  } catch (err) {
    next(err);
  }
});

/** DELETE /v1/jobs/:job_id — manually remove a job (token required). */
router.delete('/v1/jobs/:job_id', requireToken, (req, res) => {
  const existed = store.remove(req.params.job_id);
  res.json({ deleted: existed });
});

module.exports = router;

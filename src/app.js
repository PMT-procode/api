import { Hono } from 'hono';
import { parseConfig } from './config.js';
import { MemoryStore, createStore } from './store.js';
import { assertToken } from './auth.js';
import { validateReport, ValidationError } from './validate.js';
import { encryptFernet } from './fernet.js';
import { httpError } from './errors.js';

function parseLimit(raw) {
  if (raw === undefined) return 100;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw httpError(400, 'limit must be an integer in 1..1000');
  }
  return limit;
}

function isTrue(raw) {
  return ['true', '1'].includes(String(raw ?? '').toLowerCase());
}

export function createApp({ config, store } = {}) {
  const cfg = config || parseConfig();
  const st = store || new MemoryStore(cfg.ttlSeconds);
  const app = new Hono();

  /** GET /health */
  app.get('/health', async (c) => {
    const rows = await st.list();
    return c.json({ ok: true, jobs: rows.length, ttl_seconds: cfg.ttlSeconds });
  });

  /** POST /v1/report — upsert a job report (token required). */
  app.post('/v1/report', async (c) => {
    assertToken(c.req.header('authorization'), cfg);

    const declared = Number(c.req.header('content-length') || 0);
    if (declared > cfg.maxBodyBytes) {
      throw httpError(413, 'request body too large');
    }

    let body;
    try {
      body = await c.req.json();
    } catch {
      throw httpError(400, 'invalid JSON body');
    }

    const report = validateReport(body);
    await st.put(report.job_id, report);
    const row = await st.get(report.job_id);
    return c.json({ ok: true, updated_at: row.updated_at });
  });

  /** GET /v1/jobs — shared by /v1/jobs and /v1/fullmoon. */
  async function listJobs(c, { event: eventOverride } = {}) {
    const q = c.req.query();
    const event = eventOverride ?? q.event ?? null;
    const boss = q.boss ?? null;
    const exclude = q.exclude;
    const limit = parseLimit(q.limit);
    const encode = isTrue(q.encode);

    const rows = await st.list();
    const out = [];
    for (const row of rows) {
      if (exclude !== undefined && row.job_id === String(exclude)) continue;
      if (event && !row.events.some((e) => e.toLowerCase() === event.toLowerCase())) continue;
      if (boss && !row.bosses.some((b) => b.toLowerCase() === boss.toLowerCase())) continue;
      const item = { ...row };
      if (encode && cfg.fernetKey) {
        item.job_id = await encryptFernet(row.job_id, cfg.fernetKey);
      }
      out.push(item);
    }
    out.sort((a, b) => (b.updated_at - a.updated_at) || (b.players - a.players));

    return c.json({
      count: out.length,
      jobs: out.slice(0, limit),
      encoded: Boolean(encode && cfg.fernetKey),
    });
  }

  app.get('/v1/jobs', (c) => listJobs(c));
  app.get('/v1/fullmoon', (c) => listJobs(c, { event: 'fullmoon' }));

  /** GET /v1/events — event -> number of reported jobs. */
  app.get('/v1/events', async (c) => {
    const rows = await st.list();
    const counts = {};
    for (const row of rows) {
      for (const event of row.events) counts[event] = (counts[event] || 0) + 1;
    }
    return c.json({ count: rows.length, events: counts, ttl_seconds: cfg.ttlSeconds });
  });

  /** GET /v1/bosses — boss -> number of reported jobs. */
  app.get('/v1/bosses', async (c) => {
    const rows = await st.list();
    const counts = {};
    for (const row of rows) {
      for (const b of row.bosses) counts[b] = (counts[b] || 0) + 1;
    }
    return c.json({ count: rows.length, bosses: counts });
  });

  /**
   * DELETE /v1/jobs/:job_id — manually remove a job (token required).
   * NOTE: there is intentionally NO /v1/decode endpoint — decoding happens
   * client-side (your Lua script) so the server never reveals plaintext IDs.
   */
  app.delete('/v1/jobs/:job_id', async (c) => {
    assertToken(c.req.header('authorization'), cfg);
    const existed = await st.delete(c.req.param('job_id'));
    return c.json({ deleted: existed });
  });

  app.notFound((c) => c.json({ detail: 'Not Found' }, 404));

  app.onError((err, c) => {
    if (err instanceof ValidationError) return c.json({ detail: err.message }, err.status);
    if (err && Number.isInteger(err.status)) return c.json({ detail: err.message }, err.status);
    if (err && err.name === 'SyntaxError') return c.json({ detail: 'invalid JSON body' }, 400);
    console.error(err);
    return c.json({ detail: 'internal server error' }, 500);
  });

  return app;
}

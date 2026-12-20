import { Hono } from 'hono';
import { parseConfig } from './config.js';
import { MemoryStore, createStore } from './store.js';
import { assertToken } from './auth.js';
import { validateReport, ValidationError } from './validate.js';
import { encryptFernet, fingerprintJobId } from './fernet.js';
import { httpError } from './errors.js';

function parseLimit(raw) {
  if (raw === undefined) return 100;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw httpError(400, 'limit must be an integer in 1..1000');
  }
  return limit;
}

export function createApp({ config, store } = {}) {
  const cfg = config || parseConfig();
  const st = store || new MemoryStore(cfg.ttlSeconds);
  const app = new Hono();

  function requireFernetKey() {
    if (!cfg.fernetKey) {
      throw httpError(503, 'FERNET_KEY must be configured to accept or list jobs');
    }
  }

  /**
   * Encrypt any legacy plaintext rows left by an earlier deployment before
   * returning the list. The storage index is a SHA-256 fingerprint, not the ID.
   */
  async function listEncryptedRows() {
    requireFernetKey();
    const rows = await st.list();
    const byStorageId = new Map();

    for (const row of rows) {
      if (row._storage_id) {
        byStorageId.set(row._storage_id, row);
        continue;
      }

      // One-time migration for rows written by the previous plaintext-at-rest version.
      const rawId = String(row.job_id ?? '');
      if (!rawId) continue;
      const storageId = await fingerprintJobId(rawId);
      let migrated = await st.get(storageId);
      if (!migrated) {
        migrated = {
          ...row,
          job_id: await encryptFernet(rawId, cfg.fernetKey),
          _storage_id: storageId,
        };
        await st.put(storageId, migrated);
        migrated = (await st.get(storageId)) || migrated;
      }
      await st.delete(rawId);
      byStorageId.set(storageId, migrated);
    }

    return [...byStorageId.values()];
  }

  /** GET /health */
  app.get('/health', async (c) => {
    const rows = await st.list();
    return c.json({ ok: true, jobs: rows.length, ttl_seconds: cfg.ttlSeconds });
  });

  /** POST /v1/report — encrypt the full ID, then store only the Fernet token. */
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
    requireFernetKey();

    const rawId = report.job_id;
    const storageId = await fingerprintJobId(rawId);

    // Remove a same-ID plaintext row created before this encrypted-at-rest release.
    const legacy = await st.get(rawId);
    if (legacy && !legacy._storage_id && legacy.job_id === rawId) {
      await st.delete(rawId);
    }

    const encryptedId = await encryptFernet(rawId, cfg.fernetKey);
    await st.put(storageId, {
      ...report,
      job_id: encryptedId,
      _storage_id: storageId,
    });
    const row = await st.get(storageId);
    return c.json({ ok: true, encoded: true, updated_at: row.updated_at });
  });

  /** GET /v1/jobs — IDs are always encrypted at rest and in API responses. */
  async function listJobs(c, { event: eventOverride } = {}) {
    const q = c.req.query();
    const event = eventOverride ?? q.event ?? null;
    const boss = q.boss ?? null;
    const exclude = q.exclude;
    const limit = parseLimit(q.limit);
    const excludeStorageId = exclude === undefined
      ? null
      : await fingerprintJobId(String(exclude));

    const rows = await listEncryptedRows();
    const out = [];
    for (const row of rows) {
      if (excludeStorageId && row._storage_id === excludeStorageId) continue;
      if (event && !(row.events || []).some((e) => e.toLowerCase() === event.toLowerCase())) continue;
      if (boss && !(row.bosses || []).some((b) => b.toLowerCase() === boss.toLowerCase())) continue;
      const item = { ...row };
      delete item._storage_id;
      out.push(item);
    }
    out.sort((a, b) => (b.updated_at - a.updated_at) || (b.players - a.players));

    return c.json({
      count: out.length,
      jobs: out.slice(0, limit),
      encoded: true,
    });
  }

  app.get('/v1/jobs', (c) => listJobs(c));
  app.get('/v1/fullmoon', (c) => listJobs(c, { event: 'fullmoon' }));

  /** GET /v1/events — event -> number of reported jobs. */
  app.get('/v1/events', async (c) => {
    const rows = await st.list();
    const counts = {};
    for (const row of rows) {
      for (const event of row.events || []) counts[event] = (counts[event] || 0) + 1;
    }
    return c.json({ count: rows.length, events: counts, ttl_seconds: cfg.ttlSeconds });
  });

  /** GET /v1/bosses — boss -> number of reported jobs. */
  app.get('/v1/bosses', async (c) => {
    const rows = await st.list();
    const counts = {};
    for (const row of rows) {
      for (const b of row.bosses || []) counts[b] = (counts[b] || 0) + 1;
    }
    return c.json({ count: rows.length, bosses: counts });
  });

  /**
   * DELETE /v1/jobs/:job_id — manually remove a job (token required).
   * NOTE: there is intentionally NO /v1/decode endpoint — decoding happens
   * client-side (your Lua script) so the server never returns plaintext IDs.
   */
  app.delete('/v1/jobs/:job_id', async (c) => {
    assertToken(c.req.header('authorization'), cfg);
    const rawId = c.req.param('job_id');
    const storageId = await fingerprintJobId(rawId);
    let existed = await st.delete(storageId);

    // Allow deleting a legacy plaintext record during the migration window.
    if (!existed) {
      const legacy = await st.get(rawId);
      if (legacy && !legacy._storage_id && legacy.job_id === rawId) {
        existed = await st.delete(rawId);
      }
    }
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

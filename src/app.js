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

  /** Branded API landing page. */
  app.get('/', (c) => c.html(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#090d18">
  <title>TrieuDZ · Job Index API</title>
  <style>
    :root { color-scheme: dark; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    * { box-sizing: border-box; }
    body { min-height: 100vh; margin: 0; display: grid; place-items: center; padding: 24px; color: #e8eefc; background: radial-gradient(ellipse at 15% 10%, #173d42 0, transparent 38%), radial-gradient(ellipse at 90% 80%, #262252 0, transparent 42%), #090d18; }
    main { width: min(720px, 100%); padding: clamp(28px, 6vw, 52px); border: 1px solid #ffffff20; border-radius: 28px; background: linear-gradient(145deg, #131d2ae8, #101321f0); box-shadow: 0 28px 90px #0008; }
    .eyebrow { color: #7bf2c3; font-size: 12px; font-weight: 800; letter-spacing: .2em; text-transform: uppercase; }
    h1 { margin: 14px 0 10px; font-size: clamp(34px, 8vw, 58px); line-height: 1.02; letter-spacing: -.05em; }
    h1 span { color: #7bf2c3; }
    .intro { max-width: 560px; color: #aebbd0; font-size: 16px; line-height: 1.7; }
    .links { display: flex; flex-wrap: wrap; gap: 12px; margin: 26px 0 34px; }
    a { color: inherit; text-decoration: none; }
    .button { display: inline-flex; align-items: center; gap: 9px; padding: 12px 17px; border-radius: 13px; font-weight: 750; }
    .discord { color: #08120f; background: #7bf2c3; }
    .health { border: 1px solid #ffffff2b; background: #ffffff0a; }
    h2 { margin: 0 0 14px; color: #dce7f8; font-size: 14px; letter-spacing: .08em; text-transform: uppercase; }
    .routes { display: grid; gap: 10px; }
    .route { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; padding: 12px 14px; border: 1px solid #ffffff12; border-radius: 12px; background: #ffffff06; color: #acb8ca; font-size: 14px; }
    code { color: #86d9ff; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .method { min-width: 48px; color: #7bf2c3; font-size: 11px; font-weight: 900; }
    footer { margin-top: 30px; color: #78869d; font-size: 13px; }
    footer a { color: #7bf2c3; }
  </style>
</head>
<body>
  <main>
    <div class="eyebrow">Blox Fruits · API</div>
    <h1>Job Index <span>API</span></h1>
    <p class="intro">A lightweight job-report API. Job IDs are encrypted before storage; decoding stays client-side.</p>
    <div class="links">
      <a class="button discord" href="https://discord.gg/gkE38jAMg" target="_blank" rel="noopener noreferrer">Join TrieuDZ Discord ↗</a>
      <a class="button health" href="/health">Check API health</a>
    </div>
    <h2>Endpoints</h2>
    <div class="routes">
      <div class="route"><span class="method">GET</span><code>/health</code><span>service status</span></div>
      <div class="route"><span class="method">GET</span><code>/v1/jobs</code><span>encrypted job list</span></div>
      <div class="route"><span class="method">POST</span><code>/v1/report</code><span>submit a job report · token required</span></div>
    </div>
    <footer>Built by Trieu · <a href="https://discord.gg/gkE38jAMg" target="_blank" rel="noopener noreferrer">discord.gg/gkE38jAMg</a></footer>
  </main>
</body>
</html>`));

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

  app.notFound((c) => c.json({
    detail: 'Not Found',
    by: 'Trieu',
    discord: 'https://discord.gg/gkE38jAMg',
  }, 404));

  app.onError((err, c) => {
    if (err instanceof ValidationError) return c.json({ detail: err.message }, err.status);
    if (err && Number.isInteger(err.status)) return c.json({ detail: err.message }, err.status);
    if (err && err.name === 'SyntaxError') return c.json({ detail: 'invalid JSON body' }, 400);
    console.error(err);
    return c.json({ detail: 'internal server error' }, 500);
  });

  return app;
}

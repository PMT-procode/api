import { Hono } from 'hono';
import { parseConfig } from './config.js';
import { KvStore, MemoryStore, createStore } from './store.js';
import { assertToken } from './auth.js';
import { validateReport, ValidationError } from './validate.js';
import {
  encryptFernet,
  fingerprintJobId,
  fingerprintJobTitleFromJobHash,
} from './fernet.js';
import { httpError } from './errors.js';

function parseLimit(raw) {
  if (raw === undefined) return 100;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw httpError(400, 'limit must be an integer in 1..1000');
  }
  return limit;
}

const API_ROUTES = Object.freeze([
  { method: 'GET', path: '/', description: 'API landing page' },
  { method: 'GET', path: '/health', description: 'service, storage, and configuration health' },
  { method: 'POST', path: '/v1/report', description: 'submit one title report; requires Authorization token' },
  { method: 'GET', path: '/v1/titles', description: 'list title groups' },
  { method: 'GET', path: '/v1/jobs', description: 'list jobs; filter with ?title=fullmoon' },
  { method: 'GET', path: '/v1/fullmoon', description: 'list fullmoon jobs' },
  { method: 'GET', path: '/v1/events', description: 'event/title counts' },
  { method: 'GET', path: '/v1/bosses', description: 'boss/title counts' },
  { method: 'DELETE', path: '/v1/jobs/{raw_job_id}', description: 'delete a job; requires Authorization token' },
]);

function normalizedTitle(value) {
  return String(value ?? '').trim().toLowerCase();
}

function legacyTitles(row) {
  const titles = new Set();
  if (typeof row.title === 'string' && row.title.trim()) {
    titles.add(normalizedTitle(row.title));
  } else {
    for (const value of [...(row.bosses || []), ...(row.events || [])]) {
      if (typeof value === 'string' && value.trim()) titles.add(normalizedTitle(value));
    }
  }
  if (titles.size === 0) titles.add('general');
  return [...titles];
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
   * Return one row per (raw Job ID, title). Migrate earlier storage formats
   * without decrypting their existing Fernet tokens.
   */
  async function listTitleRows() {
    requireFernetKey();
    const storedRows = await st.list();
    const byStorageId = new Map();

    for (const row of storedRows) {
      if (row._storage_id && row._job_hash && row.title) {
        byStorageId.set(row._storage_id, row);
        continue;
      }

      const isPlaintextLegacy = !row._storage_id;
      const rawId = isPlaintextLegacy ? String(row.job_id ?? '') : null;
      if (isPlaintextLegacy && !rawId) continue;

      // Before title-indexing, _storage_id was just the Job ID fingerprint.
      const jobHash = row._job_hash
        || row._storage_id
        || await fingerprintJobId(rawId);
      const encryptedId = isPlaintextLegacy
        ? await encryptFernet(rawId, cfg.fernetKey)
        : row.job_id;

      for (const title of legacyTitles(row)) {
        const storageId = await fingerprintJobTitleFromJobHash(jobHash, title);
        let migrated = await st.get(storageId);
        if (!migrated) {
          migrated = {
            ...row,
            job_id: encryptedId,
            title,
            sea: Number.isInteger(row.sea) ? row.sea : 0,
            _job_hash: jobHash,
            _storage_id: storageId,
          };
          await st.put(storageId, migrated);
          migrated = (await st.get(storageId)) || migrated;
        }
        byStorageId.set(storageId, migrated);
      }

      const oldStorageId = row._storage_id || rawId;
      if (oldStorageId) await st.delete(oldStorageId);
    }

    return [...byStorageId.values()];
  }

  function publicRow(row) {
    const item = { ...row };
    delete item._storage_id;
    delete item._job_hash;
    return item;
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
    <p class="intro">A lightweight job-report API. Job IDs are encrypted before storage; titles are indexed separately.</p>
    <div class="links">
      <a class="button discord" href="https://discord.gg/gkE38jAMg" target="_blank" rel="noopener noreferrer">Join TrieuDZ Discord ↗</a>
      <a class="button health" href="/health">Check API health</a>
    </div>
    <h2>Endpoints</h2>
    <div class="routes">
      <div class="route"><span class="method">GET</span><code>/health</code><span>service status</span></div>
      <div class="route"><span class="method">GET</span><code>/v1/titles</code><span>dynamic title groups</span></div>
      <div class="route"><span class="method">GET</span><code>/v1/jobs?title=fullmoon</code><span>jobs for a title</span></div>
      <div class="route"><span class="method">POST</span><code>/v1/report</code><span>submit a title report · token required</span></div>
    </div>
    <footer>Built by Trieu · <a href="https://discord.gg/gkE38jAMg" target="_blank" rel="noopener noreferrer">discord.gg/gkE38jAMg</a></footer>
  </main>
</body>
</html>`));

  app.get('/health', async (c) => {
    const storageBackend = st instanceof KvStore ? 'cloudflare-kv' : 'memory';
    let jobs = null;
    let storageStatus = 'ok';

    try {
      jobs = (await st.list()).length;
    } catch (error) {
      storageStatus = 'error';
      console.error('Health check could not read storage:', error);
    }

    const ready = storageStatus === 'ok' && Boolean(cfg.writeToken) && Boolean(cfg.fernetKey);
    const status = storageStatus !== 'ok' ? 'unhealthy' : ready ? 'ready' : 'degraded';
    const response = {
      ok: storageStatus === 'ok',
      ready,
      status,
      service: 'Blox Fruits Job Index API',
      version: '2.0.0',
      timestamp: new Date().toISOString(),
      // Preserve the original top-level fields for existing clients.
      jobs,
      ttl_seconds: cfg.ttlSeconds,
      max_body_bytes: cfg.maxBodyBytes,
      storage: {
        backend: storageBackend,
        status: storageStatus,
        persistent: storageBackend === 'cloudflare-kv',
        jobs,
        effective_ttl_seconds: st.ttlSeconds ?? cfg.ttlSeconds,
      },
      configuration: {
        write_token_configured: Boolean(cfg.writeToken),
        fernet_key_configured: Boolean(cfg.fernetKey),
        ttl_seconds: cfg.ttlSeconds,
        max_body_bytes: cfg.maxBodyBytes,
      },
      routes: API_ROUTES,
    };

    return c.json(response, storageStatus === 'ok' ? 200 : 503);
  });

  /** POST a report; each title becomes its own record for the same job. */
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

    const jobHash = await fingerprintJobId(report.job_id);
    const storageId = await fingerprintJobTitleFromJobHash(jobHash, report.title);
    const encryptedId = await encryptFernet(report.job_id, cfg.fernetKey);
    await st.put(storageId, {
      ...report,
      job_id: encryptedId,
      _job_hash: jobHash,
      _storage_id: storageId,
    });
    const row = await st.get(storageId);
    return c.json({
      ok: true,
      encoded: true,
      title: report.title,
      updated_at: row.updated_at,
    });
  });

  async function listJobs(c, overrides = {}) {
    const q = c.req.query();
    const titleParam = overrides.title ?? q.title;
    const title = titleParam === undefined ? null : normalizedTitle(titleParam);
    const event = q.event ? normalizedTitle(q.event) : null;
    const boss = q.boss ? normalizedTitle(q.boss) : null;
    const exclude = q.exclude;
    const limit = parseLimit(q.limit);
    const excludedJobHash = exclude === undefined ? null : await fingerprintJobId(String(exclude));

    const rows = await listTitleRows();
    const out = [];
    for (const row of rows) {
      if (excludedJobHash && row._job_hash === excludedJobHash) continue;
      if (title && normalizedTitle(row.title) !== title) continue;
      if (event && normalizedTitle(row.title) !== event
        && !(row.events || []).some((e) => normalizedTitle(e) === event)) continue;
      if (boss && normalizedTitle(row.title) !== boss
        && !(row.bosses || []).some((b) => normalizedTitle(b) === boss)) continue;
      out.push(publicRow(row));
    }
    out.sort((a, b) => (b.updated_at - a.updated_at) || (b.players - a.players));

    return c.json({
      count: out.length,
      title,
      jobs: out.slice(0, limit),
      encoded: true,
    });
  }

  app.get('/v1/jobs', (c) => listJobs(c));
  app.get('/v1/fullmoon', (c) => listJobs(c, { title: 'fullmoon' }));

  app.get('/v1/titles', async (c) => {
    const rows = await listTitleRows();
    const titles = {};
    for (const row of rows) titles[row.title] = (titles[row.title] || 0) + 1;
    return c.json({ count: Object.keys(titles).length, titles });
  });

  app.get('/v1/events', async (c) => {
    const rows = await listTitleRows();
    const events = {};
    for (const row of rows) {
      if (row.events?.length) {
        for (const event of row.events) events[event] = (events[event] || 0) + 1;
      } else {
        events[row.title] = (events[row.title] || 0) + 1;
      }
    }
    return c.json({ count: rows.length, events, ttl_seconds: cfg.ttlSeconds });
  });

  app.get('/v1/bosses', async (c) => {
    const rows = await listTitleRows();
    const bosses = {};
    for (const row of rows) {
      if (row.bosses?.length) {
        for (const boss of row.bosses) bosses[boss] = (bosses[boss] || 0) + 1;
      } else if (row.title) {
        bosses[row.title] = (bosses[row.title] || 0) + 1;
      }
    }
    return c.json({ count: rows.length, bosses });
  });

  /** Remove every title record for a raw Job ID; optionally scope by ?title=. */
  app.delete('/v1/jobs/:job_id', async (c) => {
    assertToken(c.req.header('authorization'), cfg);
    const jobHash = await fingerprintJobId(c.req.param('job_id'));
    const titleParam = c.req.query('title');
    const title = titleParam === undefined ? null : normalizedTitle(titleParam);
    const rows = await listTitleRows();
    const matches = rows.filter((row) => row._job_hash === jobHash && (!title || row.title === title));
    const deleted = await Promise.all(matches.map((row) => st.delete(row._storage_id)));
    const deletedCount = deleted.filter(Boolean).length;
    return c.json({ deleted: deletedCount > 0, count: deletedCount });
  });

  app.notFound((c) => c.json({
    detail: 'Not Found',
    method: c.req.method,
    path: new URL(c.req.url).pathname,
    hint: 'Submit a title report with POST /v1/report; view records with GET /v1/jobs?title=<title>; check storage with GET /health. There is no /push or /trieudz route.',
    routes: API_ROUTES,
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

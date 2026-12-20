/**
 * End-to-end tests — no network server needed; calls app.fetch / worker.fetch
 * directly with standard Request objects.
 *
 *   npm test
 *
 * Part 1: Node-style app (in-memory store)
 * Part 2: Cloudflare Worker entry point (mock KV binding)
 */

process.env.WRITE_TOKEN = process.env.WRITE_TOKEN || 'test-write-token-123';
process.env.JOB_TTL_SECONDS = process.env.JOB_TTL_SECONDS || '120';
if (!process.env.FERNET_KEY) {
  process.env.FERNET_KEY = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
}

import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { parseConfig } from '../src/config.js';
import { MemoryStore } from '../src/store.js';
import worker from '../src/worker.js';

const TOKEN = process.env.WRITE_TOKEN;
const FERNET_KEY = process.env.FERNET_KEY;
let passed = 0;

async function call(fetchFn, method, path, { token, body, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  const res = await fetchFn(
    new Request(`http://test.local${path}`, {
      method,
      headers: h,
      body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    }),
  );
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* non-JSON body */
  }
  return { status: res.status, json };
}

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1;
      console.log(`  ok  ${name}`);
    })
    .catch((err) => {
      console.error(`FAIL  ${name}`);
      console.error(err);
      process.exitCode = 1;
    });
}

/** Minimal Cloudflare KV namespace mock (expirationTtl ignored — fine for tests). */
class MockKv {
  constructor() {
    this.data = new Map();
  }
  async get(key, type) {
    const v = this.data.get(key);
    if (v === undefined) return null;
    return type === 'json' ? JSON.parse(v) : v;
  }
  async put(key, value) {
    this.data.set(key, value);
  }
  async delete(key) {
    this.data.delete(key);
  }
  async list({ prefix = '', cursor, limit = 1000 } = {}) {
    const names = [...this.data.keys()].filter((k) => k.startsWith(prefix)).sort().slice(0, limit);
    return { keys: names.map((name) => ({ name })), list_complete: true, cursor };
  }
}

async function runSuite(label, callFn, freshJobs) {
  console.log(`\n${label}`);

  await test('GET /health returns ok', async () => {
    const { status, json } = await callFn('GET', '/health');
    assert.equal(status, 200);
    assert.equal(json.ok, true);
    assert.equal(typeof json.ttl_seconds, 'number');
  });

  await test('POST /v1/report rejects missing/wrong token (401)', async () => {
    assert.equal((await callFn('POST', '/v1/report', { body: { job_id: 'JOB_TEST_0001' } })).status, 401);
    assert.equal(
      (await callFn('POST', '/v1/report', { token: 'wrong', body: { job_id: 'JOB_TEST_0001' } })).status,
      401,
    );
  });

  await test('POST /v1/report validates payload (422)', async () => {
    const cases = [
      { job_id: 'short' },
      { job_id: 'JOB_TEST_0002', players: 101 },
      { job_id: 'JOB_TEST_0002', players: -1 },
      { job_id: 'JOB_TEST_0002', place_id: 0 },
      { job_id: 'JOB_TEST_0002', bosses: Array(51).fill('b') },
      { job_id: 'JOB_TEST_0002', events: 'fullmoon' },
      { job_id: 'JOB_TEST_0002', region: 'x'.repeat(33) },
    ];
    for (const body of cases) {
      const { status } = await callFn('POST', '/v1/report', { token: TOKEN, body });
      assert.equal(status, 422, `expected 422 for ${JSON.stringify(body)}`);
    }
  });

  await test('API fails closed when FERNET_KEY is missing', async () => {
    const noKeyConfig = { ...parseConfig(process.env), fernetKey: '' };
    const noKeyApp = createApp({ config: noKeyConfig, store: new MemoryStore(noKeyConfig.ttlSeconds) });
    const noKeyCall = (method, path, options) => call(noKeyApp.fetch.bind(noKeyApp), method, path, options);
    const post = await noKeyCall('POST', '/v1/report', {
      token: TOKEN,
      body: { job_id: 'JOB_TEST_NO_KEY' },
    });
    assert.equal(post.status, 503);
    const list = await noKeyCall('GET', '/v1/jobs');
    assert.equal(list.status, 503);
  });

  await test('POST /v1/report upserts and refreshes one row', async () => {
    await freshJobs();
    const body = {
      job_id: 'JOB_TEST_0001',
      players: 8,
      bosses: ['rip_indra'],
      events: ['fullmoon'],
      region: 'vn',
    };
    const first = await callFn('POST', '/v1/report', { token: TOKEN, body });
    assert.equal(first.status, 200);
    assert.equal(first.json.ok, true);
    assert.equal(first.json.encoded, true);

    const again = await callFn('POST', '/v1/report', { token: TOKEN, body: { ...body, players: 9 } });
    assert.equal(again.status, 200);

    const list = await callFn('GET', '/v1/jobs');
    assert.equal(list.json.count, 1);
    assert.equal(list.json.encoded, true);
    const job = list.json.jobs[0];
    assert.notEqual(job.job_id, 'JOB_TEST_0001');
    assert.ok(job.job_id.startsWith('gAAAAA'));
    assert.equal(job.players, 9);
    assert.equal(job.place_id, 2753915549);
    assert.equal(job.region, 'vn');
  });

  await test('GET /v1/jobs supports boss/event/exclude/limit filters', async () => {
    await callFn('POST', '/v1/report', {
      token: TOKEN,
      body: { job_id: 'JOB_TEST_0002', players: 3, bosses: ['darkbeard'], events: ['mirage'] },
    });

    const byBoss = await callFn('GET', '/v1/jobs?boss=rip_indra');
    assert.equal(byBoss.json.count, 1);
    assert.ok(byBoss.json.jobs[0].job_id.startsWith('gAAAAA'));

    const byBossCi = await callFn('GET', '/v1/jobs?boss=RIP_INDRA');
    assert.equal(byBossCi.json.count, 1);

    const byEvent = await callFn('GET', '/v1/jobs?event=fullmoon');
    assert.equal(byEvent.json.count, 1);

    const excluded = await callFn('GET', '/v1/jobs?exclude=JOB_TEST_0001');
    assert.equal(excluded.json.count, 1);
    assert.ok(excluded.json.jobs[0].job_id.startsWith('gAAAAA'));
    assert.equal(excluded.json.jobs[0].players, 3);

    const limited = await callFn('GET', '/v1/jobs?limit=1');
    assert.equal(limited.json.jobs.length, 1);
    assert.equal(limited.json.count, 2);

    const badLimit = await callFn('GET', '/v1/jobs?limit=0');
    assert.equal(badLimit.status, 400);
  });

  await test('GET /v1/events and /v1/bosses summarize counts', async () => {
    const events = await callFn('GET', '/v1/events');
    assert.equal(events.json.events.fullmoon, 1);
    assert.equal(events.json.events.mirage, 1);
    assert.equal(typeof events.json.ttl_seconds, 'number');

    const bosses = await callFn('GET', '/v1/bosses');
    assert.equal(bosses.json.bosses.rip_indra, 1);
    assert.equal(bosses.json.bosses.darkbeard, 1);
  });

  await test('GET /v1/fullmoon is shorthand for event=fullmoon', async () => {
    const { json } = await callFn('GET', '/v1/fullmoon');
    assert.equal(json.count, 1);
    assert.ok(json.jobs[0].job_id.startsWith('gAAAAA'));
  });

  await test('GET /v1/jobs always returns opaque Fernet tokens', async () => {
    const { json } = await callFn('GET', '/v1/jobs');
    assert.equal(json.encoded, true);
    const tok = json.jobs[0].job_id;
    assert.notEqual(tok, 'JOB_TEST_0001');
    // Fernet tokens are base64url(0x80 || ts(8B) || ...) -> start with "gAAAAA"
    assert.ok(tok.startsWith('gAAAAA'), `unexpected token prefix: ${tok.slice(0, 8)}`);
    assert.ok(tok.length > 80);
    assert.match(tok, /^[A-Za-z0-9_-]+$/, 'token must be url-safe base64');
    assert.ok(!JSON.stringify(json).includes('JOB_TEST_0001'), 'plaintext job ID leaked');
  });

  await test('no /v1/decode endpoint exists (decode is client-side only)', async () => {
    const res = await callFn('POST', '/v1/decode', { token: TOKEN, body: { job_id: 'gAAAAA...' } });
    assert.equal(res.status, 404);
    assert.equal(res.json.detail, 'Not Found');
  });

  await test('DELETE /v1/jobs/:job_id removes a job (token required)', async () => {
    const noToken = await callFn('DELETE', '/v1/jobs/JOB_TEST_0002');
    assert.equal(noToken.status, 401);

    const del = await callFn('DELETE', '/v1/jobs/JOB_TEST_0002', { token: TOKEN });
    assert.equal(del.status, 200);
    assert.equal(del.json.deleted, true);

    const missing = await callFn('DELETE', '/v1/jobs/JOB_TEST_0002', { token: TOKEN });
    assert.equal(missing.json.deleted, false);

    const list = await callFn('GET', '/v1/jobs');
    assert.equal(list.json.count, 1);
  });

  await test('unknown route returns branded 404 JSON', async () => {
    const { status, json } = await callFn('GET', '/v1/nope');
    assert.equal(status, 404);
    assert.equal(json.detail, 'Not Found');
    assert.equal(json.by, 'Trieu');
    assert.equal(json.discord, 'https://discord.gg/gkE38jAMg');
  });

  await test('malformed JSON body returns 400', async () => {
    const { status, json } = await callFn('POST', '/v1/report', {
      token: TOKEN,
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    assert.equal(status, 400);
    assert.equal(json.detail, 'invalid JSON body');
  });
}

async function main() {
  // ---------- Part 1: Node app (in-memory) ----------
  const config = parseConfig(process.env);
  const store = new MemoryStore(config.ttlSeconds);
  const app = createApp({ config, store });
  const callNode = (m, p, o) => call(app.fetch.bind(app), m, p, o);
  await runSuite('Node app (in-memory store)', callNode, () => store.clear());

  await test('GET / serves a branded landing page with Trieu Discord link', async () => {
    const response = await app.fetch(new Request('http://test.local/'));
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /text\/html/);
    const html = await response.text();
    assert.match(html, /Built by Trieu/);
    assert.match(html, /https:\/\/discord\.gg\/gkE38jAMg/);
  });

  await test('legacy plaintext rows migrate to encrypted values and opaque keys', async () => {
    const legacyStore = new MemoryStore(config.ttlSeconds);
    await legacyStore.put('LEGACY_JOB_0001', {
      job_id: 'LEGACY_JOB_0001',
      place_id: 2753915549,
      players: 5,
      bosses: [],
      events: [],
      region: null,
    });
    const legacyApp = createApp({ config, store: legacyStore });
    const migrated = await call(legacyApp.fetch.bind(legacyApp), 'GET', '/v1/jobs');
    assert.equal(migrated.status, 200);
    assert.equal(migrated.json.count, 1);
    assert.ok(migrated.json.jobs[0].job_id.startsWith('gAAAAA'));
    assert.ok(!JSON.stringify(migrated.json).includes('LEGACY_JOB_0001'));
    assert.equal(await legacyStore.get('LEGACY_JOB_0001'), null);
    const stored = [...legacyStore.map.entries()];
    assert.equal(stored.length, 1);
    assert.notEqual(stored[0][0], 'LEGACY_JOB_0001');
    assert.ok(stored[0][1].job_id.startsWith('gAAAAA'));
  });

  // ---------- Part 2: Cloudflare Worker entry (mock KV) ----------
  const kv = new MockKv();
  const env = {
    JOBS: kv,
    WRITE_TOKEN: TOKEN,
    FERNET_KEY: FERNET_KEY,
    JOB_TTL_SECONDS: '120',
  };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const callWorker = (m, p, o) =>
    call((req) => worker.fetch(req, env, ctx), m, p, o);
  await runSuite('Cloudflare Worker (mock KV binding)', callWorker, () => kv.data.clear());

  await test('worker persists encrypted rows under opaque KV indexes', async () => {
    const records = [...kv.data.entries()].filter(([key]) => key.startsWith('job:'));
    assert.ok(records.length > 0, 'expected job:* keys in KV');
    assert.ok(records.every(([key]) => !key.includes('JOB_TEST_')), 'plaintext ID leaked into KV key');
    for (const [, value] of records) {
      const row = JSON.parse(value);
      assert.ok(row.job_id.startsWith('gAAAAA'), 'KV value should store a Fernet token');
      assert.ok(!row.job_id.includes('JOB_TEST_'));
    }
    const health = await callWorker('GET', '/health');
    assert.equal(health.json.jobs, 1); // leftover JOB_TEST_0001
  });

  console.log(`\n${passed} passed${process.exitCode ? ', with failures' : ''}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

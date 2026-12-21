/** End-to-end tests for the Node app and Cloudflare Worker entry point. */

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
  const requestHeaders = { ...headers };
  if (token) requestHeaders.authorization = `Bearer ${token}`;
  if (body !== undefined) requestHeaders['content-type'] = 'application/json';
  const response = await fetchFn(new Request(`http://test.local${path}`, {
    method,
    headers: requestHeaders,
    body: body !== undefined
      ? (typeof body === 'string' ? body : JSON.stringify(body))
      : undefined,
  }));
  let json = null;
  try { json = await response.json(); } catch { /* non-JSON */ }
  return { status: response.status, json };
}

function test(name, fn) {
  return Promise.resolve().then(fn).then(() => {
    passed += 1;
    console.log(`  ok  ${name}`);
  }).catch((err) => {
    console.error(`FAIL  ${name}`);
    console.error(err);
    process.exitCode = 1;
  });
}

class MockKv {
  constructor() { this.data = new Map(); }
  async get(key, type) {
    const value = this.data.get(key);
    if (value === undefined) return null;
    return type === 'json' ? JSON.parse(value) : value;
  }
  async put(key, value) { this.data.set(key, value); }
  async delete(key) { this.data.delete(key); }
  async list({ prefix = '', cursor, limit = 1000 } = {}) {
    const names = [...this.data.keys()].filter((key) => key.startsWith(prefix)).sort().slice(0, limit);
    return { keys: names.map((name) => ({ name })), list_complete: true, cursor };
  }
}

async function runSuite(label, callFn, clearJobs) {
  console.log(`\n${label}`);

  await test('GET /health reports readiness, storage, config, and routes', async () => {
    const { status, json } = await callFn('GET', '/health');
    assert.equal(status, 200);
    assert.equal(json.ok, true);
    assert.equal(json.ready, true);
    assert.equal(json.status, 'ready');
    assert.equal(json.service, 'Blox Fruits Job Index API');
    assert.equal(typeof json.timestamp, 'string');
    assert.equal(json.jobs, 0);
    assert.equal(json.storage.status, 'ok');
    assert.ok(['memory', 'cloudflare-kv'].includes(json.storage.backend));
    assert.equal(json.storage.persistent, json.storage.backend === 'cloudflare-kv');
    assert.equal(json.configuration.write_token_configured, true);
    assert.equal(json.configuration.fernet_key_configured, true);
    assert.ok(json.routes.some((route) => route.method === 'POST' && route.path === '/v1/report'));
    assert.ok(json.routes.some((route) => route.method === 'GET' && route.path === '/v1/jobs'));
    assert.ok(!JSON.stringify(json).includes(TOKEN));
    assert.ok(!JSON.stringify(json).includes(FERNET_KEY));
  });

  await test('POST /v1/report rejects missing/wrong token (401)', async () => {
    const body = { job_id: 'JOB_TEST_0001', title: 'fullmoon' };
    assert.equal((await callFn('POST', '/v1/report', { body })).status, 401);
    assert.equal((await callFn('POST', '/v1/report', { token: 'wrong', body })).status, 401);
  });

  await test('POST /v1/report validates title, job, sea, and player fields (422)', async () => {
    const cases = [
      { job_id: 'short', title: 'fullmoon' },
      { job_id: 'JOB_TEST_0001' },
      { job_id: 'JOB_TEST_0001', title: '  ' },
      { job_id: 'JOB_TEST_0001', title: 'x'.repeat(65) },
      { job_id: 'JOB_TEST_0001', title: 'fullmoon', players: 101 },
      { job_id: 'JOB_TEST_0001', title: 'fullmoon', players: -1 },
      { job_id: 'JOB_TEST_0001', title: 'fullmoon', sea: 4 },
      { job_id: 'JOB_TEST_0001', title: 'fullmoon', place_id: 0 },
      { job_id: 'JOB_TEST_0001', title: 'fullmoon', bosses: Array(51).fill('b') },
      { job_id: 'JOB_TEST_0001', title: 'fullmoon', events: 'fullmoon' },
      { job_id: 'JOB_TEST_0001', title: 'fullmoon', region: 'x'.repeat(33) },
    ];
    for (const body of cases) {
      const { status } = await callFn('POST', '/v1/report', { token: TOKEN, body });
      assert.equal(status, 422, `expected 422 for ${JSON.stringify(body)}`);
    }
  });

  await test('reports/lists fail closed without FERNET_KEY', async () => {
    const noKeyConfig = { ...parseConfig(process.env), fernetKey: '' };
    const noKeyApp = createApp({ config: noKeyConfig, store: new MemoryStore(noKeyConfig.ttlSeconds) });
    const noKeyCall = (method, path, options) => call(noKeyApp.fetch.bind(noKeyApp), method, path, options);
    assert.equal((await noKeyCall('POST', '/v1/report', {
      token: TOKEN,
      body: { job_id: 'JOB_TEST_NO_KEY', title: 'fullmoon' },
    })).status, 503);
    assert.equal((await noKeyCall('GET', '/v1/jobs')).status, 503);
    const health = await noKeyCall('GET', '/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.ready, false);
    assert.equal(health.json.status, 'degraded');
    assert.equal(health.json.configuration.fernet_key_configured, false);
  });

  await test('same (job_id,title) updates one row with sea and players', async () => {
    await clearJobs();
    const body = {
      job_id: 'JOB_TEST_0001',
      title: ' FullMoon ',
      sea: 3,
      players: 8,
      place_id: 7449423635,
    };
    const first = await callFn('POST', '/v1/report', { token: TOKEN, body });
    assert.equal(first.status, 200);
    assert.equal(first.json.ok, true);
    assert.equal(first.json.encoded, true);
    assert.equal(first.json.title, 'fullmoon');

    const again = await callFn('POST', '/v1/report', {
      token: TOKEN,
      body: { ...body, title: 'fullmoon', sea: 2, players: 9 },
    });
    assert.equal(again.status, 200);

    const list = await callFn('GET', '/v1/jobs?title=FULLMOON');
    assert.equal(list.json.count, 1);
    assert.equal(list.json.title, 'fullmoon');
    assert.equal(list.json.jobs[0].title, 'fullmoon');
    assert.equal(list.json.jobs[0].players, 9);
    assert.equal(list.json.jobs[0].sea, 2);
    assert.equal(list.json.jobs[0].place_id, 7449423635);
    assert.ok(list.json.jobs[0].job_id.startsWith('gAAAAA'));
  });

  await test('a different title creates a separate record for the same Job ID', async () => {
    await callFn('POST', '/v1/report', {
      token: TOKEN,
      body: { job_id: 'JOB_TEST_0001', title: 'rip_indra', sea: 3, players: 9 },
    });
    await callFn('POST', '/v1/report', {
      token: TOKEN,
      body: { job_id: 'JOB_TEST_0002', title: 'darkbeard', sea: 2, players: 4 },
    });

    const all = await callFn('GET', '/v1/jobs');
    assert.equal(all.json.count, 3);
    assert.deepEqual(new Set(all.json.jobs.map((job) => job.title)), new Set(['fullmoon', 'rip_indra', 'darkbeard']));

    const fullmoon = await callFn('GET', '/v1/jobs?title=fullmoon');
    const rip = await callFn('GET', '/v1/jobs?title=rip_indra');
    assert.equal(fullmoon.json.count, 1);
    assert.equal(rip.json.count, 1);
    assert.equal(rip.json.jobs[0].sea, 3);
  });

  await test('title groups, event/boss aliases, exclude, and limit work', async () => {
    const groups = await callFn('GET', '/v1/titles');
    assert.equal(groups.json.count, 3);
    assert.equal(groups.json.titles.fullmoon, 1);
    assert.equal(groups.json.titles.rip_indra, 1);
    assert.equal(groups.json.titles.darkbeard, 1);

    assert.equal((await callFn('GET', '/v1/jobs?event=fullmoon')).json.count, 1);
    assert.equal((await callFn('GET', '/v1/jobs?boss=darkbeard')).json.count, 1);

    const excluded = await callFn('GET', '/v1/jobs?exclude=JOB_TEST_0001');
    assert.equal(excluded.json.count, 1);
    assert.equal(excluded.json.jobs[0].title, 'darkbeard');

    const limited = await callFn('GET', '/v1/jobs?limit=2');
    assert.equal(limited.json.jobs.length, 2);
    assert.equal(limited.json.count, 3);
    assert.equal((await callFn('GET', '/v1/jobs?limit=0')).status, 400);
  });

  await test('event/boss summaries and /v1/fullmoon work with title rows', async () => {
    const events = await callFn('GET', '/v1/events');
    assert.equal(events.json.events.fullmoon, 1);
    const bosses = await callFn('GET', '/v1/bosses');
    assert.equal(bosses.json.bosses.rip_indra, 1);

    const fullmoon = await callFn('GET', '/v1/fullmoon');
    assert.equal(fullmoon.json.count, 1);
    assert.equal(fullmoon.json.jobs[0].title, 'fullmoon');
  });

  await test('all Job IDs are Fernet tokens, never plaintext', async () => {
    const { json } = await callFn('GET', '/v1/jobs?title=fullmoon');
    const token = json.jobs[0].job_id;
    assert.equal(json.encoded, true);
    assert.ok(token.startsWith('gAAAAA'));
    assert.ok(token.length > 80);
    assert.match(token, /^[A-Za-z0-9_-]+$/);
    assert.ok(!JSON.stringify(json).includes('JOB_TEST_0001'));
  });

  await test('no /v1/decode endpoint exists', async () => {
    const res = await callFn('POST', '/v1/decode', { token: TOKEN, body: { job_id: 'gAAAAA...' } });
    assert.equal(res.status, 404);
    assert.equal(res.json.detail, 'Not Found');
  });

  await test('delete removes every title for a Job ID; title query can scope it', async () => {
    assert.equal((await callFn('DELETE', '/v1/jobs/JOB_TEST_0001')).status, 401);
    const oneTitle = await callFn('DELETE', '/v1/jobs/JOB_TEST_0001?title=fullmoon', { token: TOKEN });
    assert.deepEqual(oneTitle.json, { deleted: true, count: 1 });
    assert.equal((await callFn('GET', '/v1/jobs?title=fullmoon')).json.count, 0);

    const allTitles = await callFn('DELETE', '/v1/jobs/JOB_TEST_0001', { token: TOKEN });
    assert.deepEqual(allTitles.json, { deleted: true, count: 1 });
    assert.deepEqual((await callFn('DELETE', '/v1/jobs/JOB_TEST_0001', { token: TOKEN })).json,
      { deleted: false, count: 0 });
    assert.equal((await callFn('GET', '/v1/jobs')).json.count, 1); // JOB_TEST_0002 / darkbeard
  });

  await test('unknown route returns a diagnostic 404 with correct report/list routes', async () => {
    const { status, json } = await callFn('POST', '/trieudz');
    assert.equal(status, 404);
    assert.equal(json.detail, 'Not Found');
    assert.equal(json.method, 'POST');
    assert.equal(json.path, '/trieudz');
    assert.match(json.hint, /POST \/v1\/report/);
    assert.match(json.hint, /GET \/v1\/jobs/);
    assert.ok(json.routes.some((route) => route.path === '/v1/report'));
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
  const config = parseConfig(process.env);
  const nodeStore = new MemoryStore(config.ttlSeconds);
  const nodeApp = createApp({ config, store: nodeStore });
  const callNode = (method, path, options) => call(nodeApp.fetch.bind(nodeApp), method, path, options);
  await runSuite('Node app (in-memory)', callNode, () => nodeStore.clear());

  await test('GET / has TrieuDZ landing page and Discord invite', async () => {
    const response = await nodeApp.fetch(new Request('http://test.local/'));
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /text\/html/);
    const html = await response.text();
    assert.match(html, /Built by Trieu/);
    assert.match(html, /https:\/\/discord\.gg\/gkE38jAMg/);
  });

  await test('legacy plaintext data migrates to separate encrypted title rows', async () => {
    const legacyStore = new MemoryStore(config.ttlSeconds);
    await legacyStore.put('LEGACY_JOB_0001', {
      job_id: 'LEGACY_JOB_0001',
      place_id: 2753915549,
      players: 5,
      sea: 1,
      bosses: ['Darkbeard'],
      events: ['fullmoon'],
      region: null,
    });
    const legacyApp = createApp({ config, store: legacyStore });
    const migrated = await call(legacyApp.fetch.bind(legacyApp), 'GET', '/v1/jobs');
    assert.equal(migrated.status, 200);
    assert.equal(migrated.json.count, 2);
    assert.ok(migrated.json.jobs.every((row) => row.job_id.startsWith('gAAAAA')));
    assert.ok(!JSON.stringify(migrated.json).includes('LEGACY_JOB_0001'));
    assert.equal(await legacyStore.get('LEGACY_JOB_0001'), null);
    assert.equal([...legacyStore.map.values()].length, 2);
  });

  const kv = new MockKv();
  const env = {
    JOBS: kv,
    WRITE_TOKEN: TOKEN,
    FERNET_KEY,
    JOB_TTL_SECONDS: '120',
  };
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const callWorker = (method, path, options) =>
    call((request) => worker.fetch(request, env, ctx), method, path, options);
  await runSuite('Cloudflare Worker (mock KV)', callWorker, () => kv.data.clear());

  await test('Worker stores separate encrypted title records under opaque keys', async () => {
    const records = [...kv.data.entries()].filter(([key]) => key.startsWith('job:'));
    assert.equal(records.length, 1); // only JOB_TEST_0002 / darkbeard remains
    assert.ok(records.every(([key]) => !key.includes('JOB_TEST_')));
    for (const [, value] of records) {
      const row = JSON.parse(value);
      assert.ok(row.job_id.startsWith('gAAAAA'));
      assert.equal(row.title, 'darkbeard');
      assert.equal(row.sea, 2);
      assert.ok(!row.job_id.includes('JOB_TEST_'));
    }
    assert.equal((await callWorker('GET', '/v1/titles')).json.titles.darkbeard, 1);
  });

  console.log(`\n${passed} passed${process.exitCode ? ', with failures' : ''}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

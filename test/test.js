'use strict';

/**
 * End-to-end tests for the Node.js port. Runs against the Express app in-process
 * via ephemeral HTTP requests — no server process needed.
 *
 *   npm test
 *
 * Fernet round-trip tests run only when FERNET_KEY is set in the environment.
 */

process.env.WRITE_TOKEN = process.env.WRITE_TOKEN || 'test-write-token-123';
process.env.JOB_TTL_SECONDS = process.env.JOB_TTL_SECONDS || '120';
if (!process.env.FERNET_KEY) {
  process.env.FERNET_KEY = require('node:crypto').randomBytes(32).toString('base64url');
}

const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const fernet = require('../src/fernet');

const TOKEN = process.env.WRITE_TOKEN;
let server;
let base;
let passed = 0;

async function request(method, path, { token, body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(base + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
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

async function main() {
  const app = createApp();
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;

  console.log('Blox Fruits Job Index API — tests');

  await test('GET /health returns ok', async () => {
    const { status, json } = await request('GET', '/health');
    assert.equal(status, 200);
    assert.equal(json.ok, true);
    assert.equal(typeof json.ttl_seconds, 'number');
  });

  await test('POST /v1/report rejects missing token (401)', async () => {
    const { status } = await request('POST', '/v1/report', {
      body: { job_id: 'JOB_TEST_0001' },
    });
    assert.equal(status, 401);
  });

  await test('POST /v1/report rejects wrong token (401)', async () => {
    const { status } = await request('POST', '/v1/report', {
      token: 'wrong',
      body: { job_id: 'JOB_TEST_0001' },
    });
    assert.equal(status, 401);
  });

  await test('POST /v1/report validates payload (422)', async () => {
    const cases = [
      { job_id: 'short' }, // < 8 chars
      { job_id: 'JOB_TEST_0002', players: 101 }, // out of range
      { job_id: 'JOB_TEST_0002', players: -1 },
      { job_id: 'JOB_TEST_0002', place_id: 0 },
      { job_id: 'JOB_TEST_0002', bosses: Array(51).fill('b') },
      { job_id: 'JOB_TEST_0002', events: 'fullmoon' }, // not a list
      { job_id: 'JOB_TEST_0002', region: 'x'.repeat(33) },
    ];
    for (const body of cases) {
      const { status } = await request('POST', '/v1/report', { token: TOKEN, body });
      assert.equal(status, 422, `expected 422 for ${JSON.stringify(body)}`);
    }
  });

  await test('POST /v1/report upserts and refreshes one row', async () => {
    const body = {
      job_id: 'JOB_TEST_0001',
      players: 8,
      bosses: ['rip_indra'],
      events: ['fullmoon'],
      region: 'vn',
    };
    const first = await request('POST', '/v1/report', { token: TOKEN, body });
    assert.equal(first.status, 200);
    assert.equal(first.json.ok, true);

    const again = await request('POST', '/v1/report', {
      token: TOKEN,
      body: { ...body, players: 9 },
    });
    assert.equal(again.status, 200);

    const list = await request('GET', '/v1/jobs');
    assert.equal(list.json.count, 1);
    const job = list.json.jobs[0];
    assert.equal(job.job_id, 'JOB_TEST_0001');
    assert.equal(job.players, 9);
    assert.equal(job.place_id, 2753915549); // default preserved
    assert.equal(job.region, 'vn');
  });

  await test('GET /v1/jobs supports boss/event/exclude/limit filters', async () => {
    await request('POST', '/v1/report', {
      token: TOKEN,
      body: { job_id: 'JOB_TEST_0002', players: 3, bosses: ['darkbeard'], events: ['mirage'] },
    });

    const byBoss = await request('GET', '/v1/jobs?boss=rip_indra');
    assert.equal(byBoss.json.count, 1);
    assert.equal(byBoss.json.jobs[0].job_id, 'JOB_TEST_0001');

    // case-insensitive matching
    const byBossCi = await request('GET', '/v1/jobs?boss=RIP_INDRA');
    assert.equal(byBossCi.json.count, 1);

    const byEvent = await request('GET', '/v1/jobs?event=fullmoon');
    assert.equal(byEvent.json.count, 1);

    const excluded = await request('GET', '/v1/jobs?exclude=JOB_TEST_0001');
    assert.equal(excluded.json.count, 1);
    assert.equal(excluded.json.jobs[0].job_id, 'JOB_TEST_0002');

    const limited = await request('GET', '/v1/jobs?limit=1');
    assert.equal(limited.json.jobs.length, 1);
    assert.equal(limited.json.count, 2);

    const badLimit = await request('GET', '/v1/jobs?limit=0');
    assert.equal(badLimit.status, 400);
  });

  await test('GET /v1/events and /v1/bosses summarize counts', async () => {
    const events = await request('GET', '/v1/events');
    assert.equal(events.json.events.fullmoon, 1);
    assert.equal(events.json.events.mirage, 1);
    assert.equal(typeof events.json.ttl_seconds, 'number');

    const bosses = await request('GET', '/v1/bosses');
    assert.equal(bosses.json.bosses.rip_indra, 1);
    assert.equal(bosses.json.bosses.darkbeard, 1);
  });

  await test('GET /v1/fullmoon is shorthand for event=fullmoon', async () => {
    const { json } = await request('GET', '/v1/fullmoon');
    assert.equal(json.count, 1);
    assert.equal(json.jobs[0].job_id, 'JOB_TEST_0001');
  });

  await test('GET /v1/jobs?encode=true returns Fernet-encoded IDs', async () => {
    assert.ok(fernet.configured(), 'FERNET_KEY should be set for this test run');
    const { json } = await request('GET', '/v1/jobs?encode=true');
    assert.equal(json.encoded, true);
    assert.notEqual(json.jobs[0].job_id, 'JOB_TEST_0001');
    assert.ok(json.jobs[0].job_id.length > 20);

    // round-trip through the token-protected decode endpoint
    const decoded = await request('POST', '/v1/decode', {
      token: TOKEN,
      body: { job_id: json.jobs[0].job_id },
    });
    assert.equal(decoded.status, 200);
    assert.equal(decoded.json.job_id, 'JOB_TEST_0001');
  });

  await test('POST /v1/decode rejects missing token and bad ciphertext', async () => {
    const noToken = await request('POST', '/v1/decode', { body: { job_id: 'AAAA' } });
    assert.equal(noToken.status, 401);

    const bad = await request('POST', '/v1/decode', {
      token: TOKEN,
      body: { job_id: 'not-a-fernet-token' },
    });
    assert.equal(bad.status, 400);
  });

  await test('DELETE /v1/jobs/:job_id removes a job (token required)', async () => {
    const noToken = await request('DELETE', '/v1/jobs/JOB_TEST_0002');
    assert.equal(noToken.status, 401);

    const del = await request('DELETE', '/v1/jobs/JOB_TEST_0002', { token: TOKEN });
    assert.equal(del.status, 200);
    assert.equal(del.json.deleted, true);

    const missing = await request('DELETE', '/v1/jobs/JOB_TEST_0002', { token: TOKEN });
    assert.equal(missing.json.deleted, false);

    const list = await request('GET', '/v1/jobs');
    assert.equal(list.json.count, 1);
  });

  await test('unknown route returns 404 JSON', async () => {
    const { status, json } = await request('GET', '/v1/nope');
    assert.equal(status, 404);
    assert.equal(json.detail, 'Not Found');
  });

  await test('malformed JSON body returns 400', async () => {
    const res = await fetch(base + '/v1/report', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: '{not json',
    });
    assert.equal(res.status, 400);
  });

  server.close();
  console.log(`\n${passed} passed${process.exitCode ? ', with failures' : ''}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

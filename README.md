# Blox Fruits Job Index API

A small API for indexing server reports. It runs from one Hono codebase in two modes:

- **Node.js locally** — in-memory store (`npm start`)
- **Cloudflare Workers** — KV storage (`npx wrangler deploy`)

The API accepts a raw Job ID, Fernet-encrypts the **entire ID before storing it**, and always returns the Fernet token. There is intentionally **no decode endpoint**: the Roblox Lua client decodes locally with the same key.

## Run locally (Node)

```sh
npm install
export WRITE_TOKEN="$(node -e 'console.log(Buffer.from(crypto.getRandomValues(new Uint8Array(48))).toString("base64url"))')"
export FERNET_KEY="$(node -e 'console.log(Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"))')"
export JOB_TTL_SECONDS=120
npm start            # or: npm run dev (auto-restart)
```

Listens on `http://0.0.0.0:8000` (`PORT` / `HOST` env vars override).

## Deploy on Cloudflare Workers

```sh
npm install -g wrangler   # or use npx
wrangler login
wrangler kv namespace create JOBS        # copy the returned id to wrangler.toml
wrangler secret put WRITE_TOKEN          # strong random write token
wrangler secret put FERNET_KEY           # 32-byte base64url key; use the same key in Lua
wrangler deploy                          # or: npm run deploy
```

Local Worker dev: `npx wrangler dev` (uses memory storage if the KV binding is absent).

| Binding / var | Where | Purpose |
| --- | --- | --- |
| `JOBS` | KV namespace | job storage with per-key TTL (minimum 60s) |
| `WRITE_TOKEN` | secret | required for `POST /v1/report` and `DELETE /v1/jobs/:id` |
| `FERNET_KEY` | secret | required to accept/list jobs; encrypts full Job IDs before storage |
| `JOB_TTL_SECONDS` | var (default 120) | stale-job TTL |
| `MAX_BODY_BYTES` | var (default 32768) | request body cap |

Do not put `WRITE_TOKEN` in a Roblox client or public script. A client-embedded `FERNET_KEY` can be extracted, so it hides IDs from casual inspection but is not a security boundary.

## Routes

- `GET /` shows the TrieuDZ-branded API landing page and Discord link.
- Unknown paths return JSON 404 with the Trieu attribution and Discord invite.
- `POST /v1/report` accepts a raw report, encrypts its full `job_id`, then stores it. Repeated reports of the same raw ID refresh the same row. Requires `WRITE_TOKEN` and `FERNET_KEY`.
- `GET /v1/jobs` lists jobs. Each `job_id` is always a Fernet token (`encoded: true`); `?encode=true` is no longer needed. Supports `event=`, `boss=`, `exclude=<raw_job_id>`, and `limit` up to 1000.
- `GET /v1/fullmoon` is shorthand for `GET /v1/jobs?event=fullmoon`.
- `GET /v1/events` and `GET /v1/bosses` return counts.
- `GET /health` returns `{ok, jobs, ttl_seconds}`.
- `DELETE /v1/jobs/{raw_job_id}` removes a job. Requires `WRITE_TOKEN`.
- `POST /v1/decode` is intentionally absent; decoding is client-side only.

Example report:

```sh
curl -X POST https://YOUR_WORKER.workers.dev/v1/report \
 -H "Authorization: Bearer $WRITE_TOKEN" \
 -H 'Content-Type: application/json' \
 -d '{"job_id":"ROBLOX_JOB_ID","players":8,"bosses":["rip_indra"],"events":["fullmoon"]}'
```

Example read:

```sh
curl 'https://YOUR_WORKER.workers.dev/v1/jobs?event=fullmoon'
```

The response contains an opaque token such as `gAAAAA...` in `jobs[].job_id`. Your Lua client must Fernet-decrypt that value locally using the same `FERNET_KEY`.

## Encoding details

`FERNET_KEY` is URL-safe base64 for exactly 32 random bytes:

```text
16-byte signing key ‖ 16-byte encryption key
```

The server receives `a = ROBLOX_JOB_ID`, encrypts the full string using Fernet (AES-128-CBC + HMAC-SHA256), and stores `b`. KV keys use a SHA-256 fingerprint rather than the raw Job ID; stored values contain the Fernet token. `GET /v1/jobs` returns `b`; the client verifies the HMAC and decrypts to recover `a`. Old plaintext records from the previous version are migrated to encrypted values the first time they are listed.

The Lua client needs the same key to decrypt. Anyone who can extract that client key can decode tokens; this is obfuscation, not access control. Never expose `WRITE_TOKEN` in the client.

## Project layout

```
src/
  worker.js    # Cloudflare Workers entry (KV-backed)
  server.js    # Node.js entry (in-memory store)
  app.js       # Hono routes, validation, and encrypted-at-rest writes
  store.js     # MemoryStore + KvStore
  auth.js      # timing-safe write-token check
  fernet.js    # Fernet encode + opaque SHA-256 storage index (no decrypt)
  validate.js  # report payload validation
  config.js    # environment parsing for Node and Workers
  errors.js    # HTTP error helper
test/test.js   # Node + Worker-entry tests with mock KV
wrangler.toml  # Cloudflare deploy config
```

## Roblox notifier example

`examples/roblox_notifier.lua` reports to this Worker with `POST /v1/report`. It accumulates discovered boss/event tags, refreshes reports every 60 seconds, and adds the `near4h` event while the local reset timer has 30 minutes or less remaining. Configure its `WRITE_TOKEN` placeholder privately; do not publish a client script containing the token.

## Tests

```sh
npm test
```

Tests cover auth, validation, upsert, filtering, summaries, fullmoon, encrypted responses and storage, legacy-row migration, missing-key rejection, delete, branded landing/404, malformed JSON, and Worker KV behavior.

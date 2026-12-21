# Blox Fruits Job Index API

A small title-indexed API for server reports. One Hono codebase runs in two modes:

- **Node.js locally** — in-memory store (`npm start`)
- **Cloudflare Workers** — KV storage (`npx wrangler deploy`)

The reporter sends a raw Job ID plus a `title` such as `fullmoon`, `rip_indra`, or `near4h`. The API encrypts the **entire Job ID with Fernet before storing it** and keeps a separate record for each `(Job ID, title)` pair. Re-reporting the same pair updates players, sea, and timestamp instead of duplicating it. There is no decode endpoint; the Lua client decodes locally.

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

| Binding / var | Where | Purpose |
| --- | --- | --- |
| `JOBS` | KV namespace | title-specific job records with per-key TTL (minimum 60s) |
| `WRITE_TOKEN` | secret | required for report/delete requests |
| `FERNET_KEY` | secret | required for reports/lists; encrypts full Job IDs |
| `JOB_TTL_SECONDS` | var (default 120) | time before an unrefreshed title record expires |
| `MAX_BODY_BYTES` | var (default 32768) | request body cap |

Do not put `WRITE_TOKEN` in a public client. The Lua decoder needs `FERNET_KEY`, but a client-embedded key can be extracted, so it is obfuscation rather than a security boundary.

## API routes

- `GET /` — TrieuDZ-branded landing page and Discord link.
- `POST /v1/report` — submit `{job_id, title, sea, players, place_id}`. Requires `WRITE_TOKEN` and `FERNET_KEY`.
- `GET /v1/titles` — lists dynamic title groups and their record counts.
- `GET /v1/jobs?title=fullmoon` — lists only the `fullmoon` group; title matching is case-insensitive. Also supports `boss=`, `event=`, `exclude=<raw_job_id>`, and `limit` up to 1000.
- `GET /v1/jobs` — all title records; each `jobs[].job_id` is a Fernet token and includes `title`, `sea`, `players`, and timestamps.
- `GET /v1/fullmoon` — shorthand for `GET /v1/jobs?title=fullmoon`.
- `GET /v1/events` and `GET /v1/bosses` — title/event/boss counts.
- `GET /health` — reports readiness, storage backend/status and persistence, job count, TTL, body limit, secret-presence booleans, and supported routes; it never returns secret values. A deployed Worker should show `storage.backend: "cloudflare-kv"` and `storage.persistent: true`. If it shows `memory`, the KV binding is missing and reports will not persist reliably.
- Unknown paths return a diagnostic 404 including the requested method/path and route hints. There are no `/push` or `/trieudz` routes.
- `DELETE /v1/jobs/{raw_job_id}` — removes all title records for that raw ID; add `?title=fullmoon` to remove only one title. Requires `WRITE_TOKEN`.
- `POST /v1/decode` is intentionally absent; decoding happens client-side.

Example report from Lua or curl:

```sh
curl -X POST https://YOUR_WORKER.workers.dev/v1/report \
 -H "Authorization: Bearer $WRITE_TOKEN" \
 -H 'Content-Type: application/json' \
 -d '{"job_id":"ROBLOX_JOB_ID","title":"fullmoon","sea":3,"players":8,"place_id":7449423635}'
```

Then browse `https://YOUR_WORKER.workers.dev/v1/jobs?title=fullmoon` or inspect all groups at `/v1/titles`.

## Encoding and storage

`FERNET_KEY` is URL-safe base64 for exactly 32 random bytes: 16-byte signing key followed by 16-byte encryption key. Fernet encrypts the full raw Job ID using AES-128-CBC and authenticates it with HMAC-SHA256. The Worker stores the token and a SHA-256 index derived from the raw Job ID plus title; the raw ID is not used in KV key names. Different titles for the same Job ID get separate records. Old records are migrated when listed.

The Lua client must decode tokens locally with the same `FERNET_KEY`. Never add a decode endpoint or publish `WRITE_TOKEN` in a distributed client.

## Roblox notifier example

`examples/roblox_notifier.lua` calls `/v1/report` once per detected title and sends `sea` and `players`. It reports `near4h` while the local reset timer has 30 minutes or less remaining, and refreshes active titles every 60 seconds so they remain within the API TTL.

## Project layout

```
src/
  worker.js    # Cloudflare Workers entry (KV-backed)
  server.js    # Node.js entry (in-memory store)
  app.js       # Hono routes and title-indexed encrypted writes
  store.js     # MemoryStore + KvStore
  auth.js      # timing-safe write-token check
  fernet.js    # Fernet encode + SHA-256 storage indexes (no decrypt)
  validate.js  # report/title/sea validation
  config.js    # environment parsing
  errors.js    # HTTP error helper
examples/roblox_notifier.lua
wrangler.toml  # Cloudflare deploy config
```

## Tests

```sh
npm test
```

Tests cover auth, title-specific upserts, multiple titles per Job ID, sea/player fields, title queries, encrypted storage, legacy migration, missing-key rejection, delete, branded landing/404, malformed JSON, and Worker KV behavior.

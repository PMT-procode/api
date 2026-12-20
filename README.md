# Blox Fruits Job Index API

Small API for indexing server reports. It does not inspect Roblox servers; a permitted, trusted reporter must submit observations. Use only with Roblox-compliant tools and your own authorized experience.

Runs in two modes from **one codebase** (Hono, all `.js`):

- **Node.js locally** — in-memory store (`npm start`)
- **Cloudflare Workers** — KV storage (`npx wrangler deploy`)

> **No decode endpoint by design.** The server only *encodes* job IDs (`a → b`).
> Decoding happens inside your own client (Lua script) with its own copy of
> `FERNET_KEY`, so nobody can use your server to translate `b → a` ("sài chùa").

## Run locally (Node)

```sh
npm install
export WRITE_TOKEN="$(node -e 'console.log(Buffer.from(crypto.getRandomValues(new Uint8Array(48))).toString("base64url"))')"
export JOB_TTL_SECONDS=120
export FERNET_KEY="$(node -e 'console.log(Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"))')"
npm start            # or: npm run dev (auto-restart)
```

Listens on `http://0.0.0.0:8000` (`PORT` / `HOST` env vars override).

## Deploy on Cloudflare Workers

```sh
npm install -g wrangler   # or use npx
wrangler login
wrangler kv namespace create JOBS        # → copy the returned id
# paste that id into wrangler.toml ([[kv_namespaces]].id)
wrangler secret put WRITE_TOKEN          # paste a strong random token
wrangler secret put FERNET_KEY           # paste the SAME key your Lua script uses
wrangler deploy                          # or: npm run deploy
```

Local worker dev: `npx wrangler dev` (falls back to in-memory storage if the KV binding is absent).

| Binding / var | Where | Purpose |
| --- | --- | --- |
| `JOBS` | KV namespace | job storage with per-key TTL (min 60s; `JOB_TTL_SECONDS` clamped) |
| `WRITE_TOKEN` | secret | required for `POST /v1/report`, `DELETE /v1/jobs/:id` |
| `FERNET_KEY` | secret | enables `?encode=true` output (32-byte url-safe base64) |
| `JOB_TTL_SECONDS` | var (default 120) | stale-job TTL |
| `MAX_BODY_BYTES` | var (default 32768) | request body cap |

Never put `WRITE_TOKEN` or `FERNET_KEY` in a public client or in `wrangler.toml` `[vars]`.

## Routes

- `POST /v1/report` upserts a job report; same job ID refreshes rather than duplicates. *(token required)*
- `GET /v1/jobs?event=fullmoon` / `GET /v1/fullmoon` lists fresh jobs (`limit` up to 1000; `encode=true` returns opaque IDs when `FERNET_KEY` is set; `exclude=<job_id>` skips one; `boss=` case-insensitive).
- `GET /v1/events` → event → job count; `GET /v1/bosses` → boss → job count.
- `GET /health` → `{ok, jobs, ttl_seconds}`.
- `DELETE /v1/jobs/{job_id}` manually removes a job. *(token required)*
- ~~`POST /v1/decode`~~ **intentionally removed** — decoding is client-side only.

Report example:

```sh
curl -X POST https://YOUR_WORKER.workers.dev/v1/report \
 -H "Authorization: Bearer $WRITE_TOKEN" -H 'Content-Type: application/json' \
 -d '{"job_id":"ROBLOX_JOB_ID","players":8,"bosses":["rip_indra"],"events":["fullmoon"]}'
```

## Encode flow: how `a` becomes `b`

```
env FERNET_KEY = base64url( Signing-key(16B) ‖ Encryption-key(16B) )   # same key for server + your Lua

GET /v1/jobs?encode=true
  job_id "a" = "ROBLOX_JOB_123"
       │  encrypt (AES-128-CBC + HMAC-SHA256, Fernet spec)
       ▼
  job_id "b" = "gAAAAABrJ-woU7R1NxCHUhopUrlCb8fgHzKQr-6u3VPHQuLe_G..."
```

`b` is `base64url( 0x80 ‖ timestamp(8B) ‖ IV(16B) ‖ AES-128-CBC(a) ‖ HMAC-SHA256 )`.
Without the key nobody can read or tamper with `b` (tampering breaks the HMAC).

**Your Lua script decodes locally** with the same `FERNET_KEY` (AES-128-CBC decrypt + HMAC check) — the server has no decode route, so third parties cannot ask *your* API to translate `b → a`.

> ⚠️ Honest limitation (same as the original service): if the key is embedded
> in a script that runs on the client, a determined user can extract it — the
> encoding is obfuscation, not access control. Keeping the key server-side and
> never shipping decode to untrusted clients is what makes it hold up.

## Project layout

```
src/
  worker.js    # Cloudflare Workers entry (KV-backed, cached app per env)
  server.js    # Node.js entry (in-memory store)
  app.js       # Hono app: all routes, validation, error/404 handling
  store.js     # MemoryStore + KvStore (same async interface)
  auth.js      # timing-safe write-token check
  fernet.js    # Fernet ENCODE via Web Crypto (no decrypt in this codebase)
  validate.js  # payload validation (Pydantic Report equivalent)
  config.js    # env config for both platforms
  errors.js    # httpError helper
test/test.js   # 25 tests: Node app + Worker entry with mock KV (npm test)
wrangler.toml  # Cloudflare deploy config
```

## Tests

```sh
npm test
```

Covers both platforms: health, auth rejection, report validation/upsert, filters, event/boss summaries, fullmoon shorthand, opaque encode output, **absence of `/v1/decode`**, delete, 404/malformed-JSON, and KV persistence through the Worker entry point.

## Production protection

Writes require a strong token; payloads are validated (body capped, `job_id` 8–128 chars, ≤50 bosses/events, `players` 0–100). Avoid unbounded public writes: rotate/revoke tokens, use HTTPS, cap request body at the proxy, add per-token quotas if abused, and log rejections. Node mode is in-memory and single-process (resets on restart); Workers mode persists in KV but is eventually consistent across edge locations. For stricter consistency, move storage to Durable Objects or Redis. Add reporter identity/signatures and reject implausible heartbeat/player values. Never trust reported boss/event data without server-side verification.

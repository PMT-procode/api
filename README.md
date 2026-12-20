# Blox Fruits Job Index API (Node.js)

Small Node.js/Express service for indexing server reports. It does not inspect Roblox servers; a permitted, trusted reporter must submit observations. Use only with Roblox-compliant tools and your own authorized experience.

This is a full port of the original FastAPI service — every endpoint, validation rule, and auth behaviour is preserved.

## Run

```sh
npm install
export WRITE_TOKEN="$(node -e 'console.log(require("crypto").randomBytes(48).toString("base64url"))')"
export JOB_TTL_SECONDS=120
# Optional encryption-at-rest/response key (url-safe base64, 32 bytes):
export FERNET_KEY="$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64url"))')"
npm start            # or: npm run dev (auto-restart on change)
```

Service listens on `http://0.0.0.0:8000` (`PORT`/`HOST` env vars override).

API docs: this port serves plain JSON endpoints; the original OpenAPI spec lives at `/docs` on the Python service. In production put behind an HTTPS reverse proxy. Do not put the write token or Fernet secret in a public client. `Authorization: Bearer <WRITE_TOKEN>` is required for writes.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `WRITE_TOKEN` | *(empty)* | Shared secret for write endpoints; if unset, **all writes are rejected** |
| `JOB_TTL_SECONDS` | `120` | Jobs older than this are dropped on every read/write |
| `FERNET_KEY` | *(empty)* | Optional url-safe base64 32-byte key enabling `encode=true` / `/v1/decode` |
| `PORT` | `8000` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `MAX_BODY_BYTES` | `32768` | Request body size cap |

## Routes

- `POST /v1/report` upserts a job report; same job ID refreshes rather than duplicates. *(token required)*
- `GET /v1/jobs?event=fullmoon` / `GET /v1/fullmoon` lists all matching fresh jobs (default maximum 100; set `limit` up to 1000; `encode=true` returns encrypted IDs when `FERNET_KEY` is set).
- `GET /v1/jobs?boss=rip_indra` filters boss name (case-insensitive); `exclude=<job_id>` skips one job.
- `GET /v1/events` gives event → number of reported jobs; `/v1/bosses` gives boss → number of jobs.
- `POST /v1/decode` decrypts an encoded job ID. *(token required — do not publish)*
- `GET /health` checks service status.
- `DELETE /v1/jobs/{job_id}` manually removes a job. *(token required)*

Report example:

```sh
curl -X POST http://localhost:8000/v1/report \
 -H "Authorization: Bearer $WRITE_TOKEN" -H 'Content-Type: application/json' \
 -d '{"job_id":"ROBLOX_JOB_ID","players":8,"bosses":["rip_indra"],"events":["fullmoon"]}'
```

## Project layout

```
src/
  server.js    # entry point: HTTP listen + graceful shutdown
  app.js       # Express app: JSON body parsing, error handling, 404
  routes.js    # all /v1 routes (report, jobs, events, bosses, fullmoon, decode, delete)
  store.js     # in-memory job store with TTL cleanup + idempotent upsert
  auth.js      # timing-safe write-token check (Bearer optional, as in the Python port)
  fernet.js    # Fernet encrypt/decrypt via node:crypto (Python-Fernet compatible)
  validate.js  # payload validation mirroring the Pydantic Report model
  config.js    # env configuration
test/test.js   # end-to-end tests against the app (npm test)
```

## Tests

```sh
npm test
```

Covers: health, auth rejection, report validation/upsert, job listing + filters, event/boss summaries, fullmoon shorthand, delete, and (when `FERNET_KEY` is set) encrypt → decode round-trip.

## Encoded IDs: important limitation

`GET /v1/jobs?encode=true` encrypts IDs using Fernet if configured. `/v1/decode` is deliberately write-token protected; do not ship that secret to a public script. If a client has the decryption key, a determined user can extract it, so encoding is obfuscation, not access control. The secure pattern is to keep secrets server-side and issue short-lived signed/authorized hop responses. Fernet encrypts the returned ID but does not make an exposed client key secret.

## Production protection

This has no fixed request rate limit, but requires a strong write token and validates payload sizes (body capped at `MAX_BODY_BYTES`, `job_id` 8–128 chars, ≤50 bosses/events, `players` 0–100). Avoid unbounded public writes: rotate/revoke tokens, use HTTPS, cap request body at the proxy, add per-token quotas or proof-of-work if abused, and log rejections. Current storage is in-memory and single-process; it resets on restart and is not shared by multiple workers. For scale, replace the Map storage with Redis (TTL per key, atomic upsert, shared stats) and run behind a proxy. Add reporter identity/signatures and reject implausible heartbeat/player values. Never trust reported boss/event data without server-side verification.

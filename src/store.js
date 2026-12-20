/**
 * Job stores with one async interface:
 *   put(id, row) / get(id) / delete(id) / list() / clear()
 *
 * - MemoryStore: local Node process (single process/demo).
 * - KvStore:     Cloudflare Workers KV (TTL handled by KV `expirationTtl`;
 *                KV minimum TTL is 60s, so shorter TTLs are clamped).
 */

function epochNow() {
  return Math.floor(Date.now() / 1000);
}

export class MemoryStore {
  constructor(ttlSeconds) {
    this.ttlSeconds = ttlSeconds;
    this.map = new Map();
  }

  clean() {
    const cutoff = epochNow() - this.ttlSeconds;
    for (const [id, row] of this.map) {
      if (row.updated_at < cutoff) this.map.delete(id);
    }
  }

  async put(id, row) {
    this.clean();
    // `id` is an opaque storage index; row.job_id may be an encrypted Fernet token.
    // Repeated heartbeats refresh the same index rather than duplicate jobs.
    this.map.set(id, { ...row, updated_at: epochNow() });
  }

  async get(id) {
    this.clean();
    return this.map.get(id) ?? null;
  }

  async delete(id) {
    this.clean();
    return this.map.delete(id);
  }

  async list() {
    this.clean();
    return [...this.map.values()];
  }

  async clear() {
    this.map.clear();
  }
}

export class KvStore {
  constructor(kv, ttlSeconds) {
    this.kv = kv;
    this.ttlSeconds = Math.max(60, ttlSeconds); // KV minimum expirationTtl is 60s
  }

  async put(id, row) {
    await this.kv.put(`job:${id}`, JSON.stringify({ ...row, updated_at: epochNow() }), {
      expirationTtl: this.ttlSeconds,
    });
  }

  async get(id) {
    return this.kv.get(`job:${id}`, 'json');
  }

  async delete(id) {
    const existed = (await this.get(id)) !== null;
    await this.kv.delete(`job:${id}`);
    return existed;
  }

  async list() {
    const out = [];
    let cursor;
    do {
      const page = await this.kv.list({ prefix: 'job:', cursor, limit: 1000 });
      const values = await Promise.all(page.keys.map((k) => this.kv.get(k.name, 'json')));
      for (const v of values) if (v) out.push(v);
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    return out;
  }

  async clear() {
    let cursor;
    do {
      const page = await this.kv.list({ prefix: 'job:', cursor, limit: 1000 });
      await Promise.all(page.keys.map((k) => this.kv.delete(k.name)));
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  }
}

/** Pick KV when the binding exists (Cloudflare), otherwise in-memory (Node/local). */
export function createStore(env, config) {
  if (env && env.JOBS) return new KvStore(env.JOBS, config.ttlSeconds);
  return new MemoryStore(config.ttlSeconds);
}

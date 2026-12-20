import { parseConfig } from './config.js';
import { createApp } from './app.js';
import { createStore } from './store.js';

/**
 * Cloudflare Workers entry point.
 *
 * Bindings / configuration (wrangler.toml + secrets):
 *   JOBS             KV namespace binding (job storage, TTL per key)
 *   WRITE_TOKEN      secret — required for POST /v1/report and DELETE
 *   FERNET_KEY       secret — required; full job IDs are Fernet-encrypted before storage
 *   JOB_TTL_SECONDS  var (default 120; KV clamps to >= 60)
 *
 * Without the KV binding (bare `wrangler dev`), falls back to in-memory storage.
 * One app instance is cached per env object per isolate.
 */
const apps = new WeakMap();

function getApp(env) {
  let app = apps.get(env);
  if (!app) {
    const config = parseConfig(env);
    const store = createStore(env, config);
    app = createApp({ config, store });
    apps.set(env, app);
  }
  return app;
}

export default {
  fetch(request, env, ctx) {
    return getApp(env ?? {}).fetch(request, env, ctx);
  },
};

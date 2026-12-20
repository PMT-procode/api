import { serve } from '@hono/node-server';
import { parseConfig } from './config.js';
import { createApp } from './app.js';
import { MemoryStore } from './store.js';

const config = parseConfig(process.env);
const store = new MemoryStore(config.ttlSeconds);
const app = createApp({ config, store });

serve({ fetch: app.fetch, port: config.port, hostname: config.host });

console.log(
  `Blox Fruits Job Index API (Node) listening on http://${config.host}:${config.port} ` +
    `(ttl=${config.ttlSeconds}s, write_token=${config.writeToken ? 'set' : 'NOT SET'}, ` +
    `fernet=${config.fernetKey ? 'set' : 'off'})`,
);

function shutdown() {
  store.clear();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

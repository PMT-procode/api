'use strict';

const config = require('./config');
const { createApp } = require('./app');
const store = require('./store');

const app = createApp();

const server = app.listen(config.port, config.host, () => {
  // eslint-disable-next-line no-console
  console.log(
    `Blox Fruits Job Index API listening on http://${config.host}:${config.port} ` +
      `(ttl=${config.ttlSeconds}s, write_token=${config.writeToken ? 'set' : 'NOT SET'}, ` +
      `fernet=${config.fernetKey ? 'set' : 'off'})`
  );
});

function shutdown() {
  store.clear();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

module.exports = { app, server };

'use strict';

const express = require('express');
const config = require('./config');
const routes = require('./routes');
const { ValidationError } = require('./validate');

function createApp() {
  const app = express();

  app.disable('x-powered-by');
  app.use(express.json({ limit: config.maxBodyBytes }));

  app.use(routes);

  // Malformed JSON body -> 400 (FastAPI-compatible shape).
  app.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') {
      return res.status(err.type === 'entity.too.large' ? 413 : 400).json({
        detail: err.type === 'entity.too.large' ? 'request body too large' : 'invalid JSON body',
      });
    }
    if (err instanceof ValidationError) {
      return res.status(err.status).json({ detail: err.message });
    }
    if (err && Number.isInteger(err.status)) {
      return res.status(err.status).json({ detail: err.message });
    }
    // eslint-disable-next-line no-console
    console.error(err);
    return res.status(500).json({ detail: 'internal server error' });
  });

  // 404 fallback.
  app.use((req, res) => {
    res.status(404).json({ detail: 'Not Found' });
  });

  return app;
}

module.exports = { createApp };

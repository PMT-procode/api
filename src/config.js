'use strict';

const config = {
  ttlSeconds: parseInt(process.env.JOB_TTL_SECONDS || '120', 10),
  writeToken: process.env.WRITE_TOKEN || '',
  // Optional: API may return opaque encrypted job IDs when configured.
  fernetKey: process.env.FERNET_KEY || '',
  port: parseInt(process.env.PORT || '8000', 10),
  host: process.env.HOST || '0.0.0.0',
  maxBodyBytes: parseInt(process.env.MAX_BODY_BYTES || '32768', 10),
};

if (!Number.isFinite(config.ttlSeconds) || config.ttlSeconds <= 0) {
  config.ttlSeconds = 120;
}
if (!Number.isFinite(config.port)) config.port = 8000;
if (!Number.isFinite(config.maxBodyBytes) || config.maxBodyBytes <= 0) {
  config.maxBodyBytes = 32768;
}

module.exports = config;

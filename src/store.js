'use strict';

const config = require('./config');

// In-memory store is suitable for a single process/demo. Use Redis for multi-worker production.
const jobs = new Map();

function now() {
  return Math.floor(Date.now() / 1000);
}

/** Drop jobs whose last heartbeat is older than the TTL. */
function clean() {
  const cutoff = now() - config.ttlSeconds;
  for (const [jid, row] of jobs) {
    if (row.updated_at < cutoff) jobs.delete(jid);
  }
}

/** Idempotent upsert: repeated heartbeats refresh one row, not duplicate jobs. */
function upsert(jobId, row) {
  clean();
  jobs.set(jobId, { ...row, updated_at: now() });
}

function remove(jobId) {
  clean();
  return jobs.delete(jobId);
}

function all() {
  clean();
  return jobs;
}

function clear() {
  jobs.clear();
}

module.exports = { jobs, now, clean, upsert, remove, all, clear };

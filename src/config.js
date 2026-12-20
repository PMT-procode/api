/** Build a config object from an env source (process.env on Node, CF env on Workers). */
export function parseConfig(env = process.env) {
  let ttlSeconds = parseInt(env.JOB_TTL_SECONDS ?? '120', 10);
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) ttlSeconds = 120;

  let port = parseInt(env.PORT ?? '8000', 10);
  if (!Number.isFinite(port) || port <= 0) port = 8000;

  let maxBodyBytes = parseInt(env.MAX_BODY_BYTES ?? '32768', 10);
  if (!Number.isFinite(maxBodyBytes) || maxBodyBytes <= 0) maxBodyBytes = 32768;

  return {
    ttlSeconds,
    writeToken: env.WRITE_TOKEN || '',
    // Optional: API may return opaque encrypted job IDs when configured.
    fernetKey: env.FERNET_KEY || '',
    port,
    host: env.HOST || '0.0.0.0',
    maxBodyBytes,
  };
}

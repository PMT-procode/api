/**
 * Report validation. The report title is a dynamic category key, for example
 * `fullmoon`, `rip_indra`, or a fruit name. Each (job_id, title) is its own row.
 */

export const DEFAULT_PLACE_ID = 2753915549;

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.status = 422;
  }
}

function isInt(value) {
  return typeof value === 'number' && Number.isInteger(value);
}

function isString(value) {
  return typeof value === 'string';
}

function checkStringList(value, field, maxLen) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new ValidationError(`${field} must be a list of strings`);
  }
  if (value.length > 50) {
    throw new ValidationError(`${field} may have at most 50 items`);
  }
  for (const item of value) {
    if (!isString(item)) {
      throw new ValidationError(`${field} items must be strings`);
    }
    if (item.length > maxLen) {
      throw new ValidationError(`${field} items must be at most ${maxLen} characters`);
    }
  }
  return value;
}

export function validateReport(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('request body must be a JSON object');
  }

  const jobId = body.job_id;
  if (!isString(jobId) || jobId.length < 8 || jobId.length > 128) {
    throw new ValidationError('job_id must be a string of length 8..128');
  }

  if (!isString(body.title) || !body.title.trim() || body.title.trim().length > 64) {
    throw new ValidationError('title must be a non-empty string of at most 64 characters');
  }
  const title = body.title.trim().toLowerCase();

  let placeId = DEFAULT_PLACE_ID;
  if (body.place_id !== undefined) {
    if (!isInt(body.place_id) || body.place_id <= 0) {
      throw new ValidationError('place_id must be an integer > 0');
    }
    placeId = body.place_id;
  }

  let players = 0;
  if (body.players !== undefined) {
    if (!isInt(body.players) || body.players < 0 || body.players > 100) {
      throw new ValidationError('players must be an integer in 0..100');
    }
    players = body.players;
  }

  let sea = 0;
  if (body.sea !== undefined) {
    if (!isInt(body.sea) || body.sea < 0 || body.sea > 3) {
      throw new ValidationError('sea must be an integer in 0..3');
    }
    sea = body.sea;
  }

  const bosses = checkStringList(body.bosses, 'bosses', 64);
  const events = checkStringList(body.events, 'events', 64);

  let region = null;
  if (body.region !== undefined && body.region !== null) {
    if (!isString(body.region) || body.region.length > 32) {
      throw new ValidationError('region must be a string of at most 32 characters or null');
    }
    region = body.region;
  }

  return { job_id: jobId, title, place_id: placeId, players, sea, bosses, events, region };
}

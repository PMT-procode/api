'use strict';

/**
 * Payload validation mirroring the Pydantic `Report` model of the Python service:
 *   job_id: str (8..128), place_id: int > 0 (default 2753915549),
 *   players: int 0..100 (default 0), bosses: list[str] <= 50,
 *   events: list[str] <= 50, region: str|null <= 32
 */

const DEFAULT_PLACE_ID = 2753915549;

class ValidationError extends Error {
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

function validateReport(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('request body must be a JSON object');
  }

  const jobId = body.job_id;
  if (!isString(jobId) || jobId.length < 8 || jobId.length > 128) {
    throw new ValidationError('job_id must be a string of length 8..128');
  }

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

  const bosses = checkStringList(body.bosses, 'bosses', 64);
  const events = checkStringList(body.events, 'events', 64);

  let region = null;
  if (body.region !== undefined && body.region !== null) {
    if (!isString(body.region) || body.region.length > 32) {
      throw new ValidationError('region must be a string of at most 32 characters or null');
    }
    region = body.region;
  }

  return { job_id: jobId, place_id: placeId, players, bosses, events, region };
}

module.exports = { validateReport, ValidationError };

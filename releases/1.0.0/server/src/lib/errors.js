/**
 * Error types shared by services, adapters and routes.
 *
 * Routes never build error bodies by hand: they throw an AppError (or let a
 * HookVetoError / UpstreamError bubble up) and the central error handler in
 * app.js turns it into { error: CODE, message, details? } with the right
 * HTTP status.
 */

export class AppError extends Error {
  /**
   * @param {number} statusCode HTTP status
   * @param {string} code machine-readable, UPPER_SNAKE
   * @param {string} message user-facing
   * @param {object} [details]
   */
  constructor(statusCode, code, message, details) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.expose = true;
  }
}

export const badRequest = (code, message, details) => new AppError(400, code, message, details);
export const unauthorized = (message = 'Please sign in.') => new AppError(401, 'UNAUTHENTICATED', message);
export const forbidden = (message = 'You do not have access to this.') => new AppError(403, 'FORBIDDEN', message);
export const notFound = (what = 'Resource') => new AppError(404, 'NOT_FOUND', `${what} not found.`);
export const conflict = (code, message, details) => new AppError(409, code, message, details);
export const unavailable = (code, message, details) => new AppError(503, code, message, details);

/** A call to OPNsense, Sunshine, the agent or Google failed. */
export class UpstreamError extends Error {
  /**
   * @param {string} service opnsense | sunshine | agent | google
   * @param {string} message
   * @param {object} [opts]
   * @param {number} [opts.status] upstream HTTP status, if any
   * @param {unknown} [opts.body] upstream response body (never secrets)
   * @param {Error} [opts.cause]
   */
  constructor(service, message, { status, body, cause } = {}) {
    super(`${service}: ${message}`, { cause });
    this.name = 'UpstreamError';
    this.service = service;
    this.status = status;
    this.body = body;
    this.statusCode = 502;
    this.code = `${service.toUpperCase()}_ERROR`;
  }
}

/** Translate a SQLite error raised by our triggers/constraints into an AppError, or return null. */
export function fromSqliteError(err) {
  const msg = String(err?.message ?? '');
  if (msg.includes('BOOKING_OVERLAP')) {
    return conflict('BOOKING_OVERLAP', 'That time slot overlaps an existing booking on this PC.');
  }
  if (err?.code === 'SQLITE_CONSTRAINT_UNIQUE' || msg.includes('UNIQUE constraint failed')) {
    const field = msg.split('UNIQUE constraint failed:')[1]?.trim() ?? 'value';
    return conflict('DUPLICATE', `Another record already uses this ${field.split('.').pop()}.`, { field });
  }
  if (err?.code === 'SQLITE_CONSTRAINT_CHECK' || msg.includes('CHECK constraint failed')) {
    return badRequest('INVALID_VALUE', 'One of the values is not allowed.', { constraint: msg });
  }
  return null;
}

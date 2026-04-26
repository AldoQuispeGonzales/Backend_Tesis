export class HttpError extends Error {
  /** @param {number} status */
  constructor(status, message, code = null, details = null) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function badRequest(message, code = 'BAD_REQUEST', details = null) {
  return new HttpError(400, message, code, details);
}

export function notFound(message, code = 'NOT_FOUND', details = null) {
  return new HttpError(404, message, code, details);
}

export function unauthorized(message, code = 'UNAUTHORIZED', details = null) {
  return new HttpError(401, message, code, details);
}

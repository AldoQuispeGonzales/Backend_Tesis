import { HttpError } from '../util/httpError.js';

export function errorHandler(err, _req, res, _next) {
  // Log for diagnostics (especially in local dev).
  try {
    // eslint-disable-next-line no-console
    console.error(err);
  } catch {
    // ignore
  }

  // PG errors
  if (err?.code === '23505') {
    return res.status(409).json({ error: 'CONFLICT', message: 'Registro duplicado.', detail: err.detail || null });
  }

  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: err.code || 'ERROR', message: err.message, details: err.details || null });
  }

  const status = Number(err?.statusCode || err?.status || 500);
  const prod = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
  const message = status >= 500 ? 'Error interno del servidor.' : String(err?.message || 'Error');
  const detail = prod ? null : String(err?.message || err);
  res.status(status).json({ error: 'ERROR', message, detail });
}

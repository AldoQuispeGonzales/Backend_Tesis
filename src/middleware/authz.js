import jwt from 'jsonwebtoken';

import { unauthorized } from '../util/httpError.js';
import { withClient } from '../db/pool.js';

const JWT_SECRET = String(process.env.JWT_SECRET || 'dev_jwt_secret_change_me');

function methodToAction(method) {
  const m = String(method || '').toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return 'read';
  if (m === 'DELETE') return 'delete';
  return 'write';
}

export function requireAuth(req, _res, next) {
  try {
    const auth = String(req.headers?.authorization || '');
    const m = auth.match(/^Bearer\s+(.+)$/i);
    if (!m) throw unauthorized('Falta token de acceso', 'MISSING_TOKEN');

    const payload = jwt.verify(m[1], JWT_SECRET);
    const userId = Number(payload?.sub);
    if (!Number.isFinite(userId) || userId < 1) throw unauthorized('Token inválido', 'INVALID_TOKEN');

    req.auth = {
      userId,
      username: String(payload?.username || ''),
      role: String(payload?.role || '')
    };
    next();
  } catch {
    next(unauthorized('Token inválido o expirado', 'INVALID_TOKEN'));
  }
}

async function hasPermission(userId, moduleName, requiredAction) {
  return withClient(async (client) => {
    const q = await client.query(
      `SELECT 1
       FROM app_users u
       JOIN role_permissions rp ON rp.role_id = u.role_id
       JOIN permissions p ON p.id = rp.permission_id
       WHERE u.id = $1
         AND u.status = 'Activo'::user_status
         AND (u.expires_at IS NULL OR u.expires_at > NOW())
         AND p.module = $2
         AND (
           p.type = 'admin'::permission_type
           OR ($3 = 'read' AND p.type IN ('read'::permission_type, 'write'::permission_type, 'delete'::permission_type, 'admin'::permission_type))
           OR ($3 = 'write' AND p.type IN ('write'::permission_type, 'delete'::permission_type, 'admin'::permission_type))
           OR ($3 = 'delete' AND p.type IN ('delete'::permission_type, 'admin'::permission_type))
           OR ($3 = 'admin' AND p.type = 'admin'::permission_type)
         )
       LIMIT 1`,
      [userId, moduleName, requiredAction]
    );
    return Boolean(q.rows[0]);
  });
}

export async function requireUserActive(req, _res, next) {
  try {
    const userId = Number(req.auth?.userId || 0);
    if (!Number.isFinite(userId) || userId < 1) throw unauthorized('Token inválido', 'INVALID_TOKEN');

    const out = await withClient(async (client) => {
      const q = await client.query(
        `SELECT id, username, status, is_temporary AS "isTemporary", expires_at AS "expiresAt"
         FROM app_users
         WHERE id = $1
         LIMIT 1`,
        [userId]
      );
      return q.rows[0] || null;
    });

    if (!out) throw unauthorized('Usuario no encontrado', 'USER_NOT_FOUND');
    if (String(out.status || '') !== 'Activo') throw unauthorized('Usuario inactivo', 'USER_INACTIVE');
    if (out.expiresAt && new Date(out.expiresAt).getTime() <= Date.now()) {
      if (Boolean(out.isTemporary)) {
        await withClient(async (client) => {
          await client.query(
            `DELETE FROM app_users
             WHERE id = $1
               AND is_temporary = TRUE
               AND expires_at IS NOT NULL
               AND expires_at <= NOW()`,
            [userId]
          );
        });
      }
      throw unauthorized('Usuario temporal expirado', 'USER_EXPIRED');
    }

    req.auth = {
      ...req.auth,
      username: String(out.username || req.auth?.username || ''),
      isTemporary: Boolean(out.isTemporary),
      expiresAt: out.expiresAt ? String(out.expiresAt) : null
    };

    next();
  } catch (e) {
    next(e);
  }
}

export function requirePermission(moduleName, actionOrResolver = 'read') {
  return async (req, _res, next) => {
    try {
      const auth = req.auth || {};
      const userId = Number(auth.userId || 0);
      const role = String(auth.role || '');
      if (!Number.isFinite(userId) || userId < 1) throw unauthorized('Token inválido', 'INVALID_TOKEN');

      // Admin role short-circuit.
      if (role === 'Admin') {
        next();
        return;
      }

      const action = typeof actionOrResolver === 'function' ? actionOrResolver(req) : actionOrResolver;
      const ok = await hasPermission(userId, moduleName, action || methodToAction(req.method));
      if (!ok) throw unauthorized('No tienes permisos para esta operación', 'FORBIDDEN');
      next();
    } catch (e) {
      next(e);
    }
  };
}

export function authorizeByPolicy(req, res, next) {
  const p = String(req.path || '').toLowerCase();
  const method = String(req.method || '').toUpperCase();

  // Temporary users: read-only exploration mode.
  if (req.auth?.isTemporary && !['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    return next(unauthorized('Usuario temporal en modo solo lectura: no puede guardar cambios', 'TEMP_READ_ONLY'));
  }

  const action = methodToAction(req.method);

  if (p.startsWith('/auth/')) return next();
  if (p.startsWith('/notifications')) return next();

  if (p.startsWith('/document-series')) return requirePermission('config', 'admin')(req, res, next);
  if (p.startsWith('/config')) return requirePermission('config', 'admin')(req, res, next);
  if (p.startsWith('/reports')) return requirePermission('reports', 'read')(req, res, next);
  if (p.startsWith('/billing')) return requirePermission('billing', action)(req, res, next);
  if (p.startsWith('/clients')) return requirePermission('clients', action)(req, res, next);
  if (p.startsWith('/orders')) return requirePermission('orders', action)(req, res, next);
  if (p.startsWith('/vehicles')) return requirePermission('orders', action)(req, res, next);
  if (p.startsWith('/drivers')) return requirePermission('orders', action)(req, res, next);
  if (p.startsWith('/maps') || p.startsWith('/lookup')) return requirePermission('routes', 'read')(req, res, next);

  return next();
}

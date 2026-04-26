import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { randomBytes } from 'node:crypto';

import { asyncHandler } from '../middleware/asyncHandler.js';
import { badRequest, notFound } from '../util/httpError.js';
import { withClient } from '../db/pool.js';
import { requireAuth, requirePermission } from '../middleware/authz.js';

function validatePasswordPolicy(raw) {
  const password = String(raw || '');
  if (password.length < 8) return 'La contraseña debe tener al menos 8 caracteres.';
  if (password.length > 72) return 'La contraseña no debe superar 72 caracteres.';
  if (!/[A-Za-z]/.test(password)) return 'La contraseña debe incluir al menos una letra.';
  if (!/\d/.test(password)) return 'La contraseña debe incluir al menos un número.';
  return null;
}

const JWT_SECRET = String(process.env.JWT_SECRET || 'dev_jwt_secret_change_me');
const ACCESS_TOKEN_TTL = String(process.env.JWT_ACCESS_TTL || '15m');
const REFRESH_TOKEN_DAYS = Math.max(1, Number(process.env.JWT_REFRESH_DAYS || 7) || 7);

function normalizeIp(ip) {
  const raw = String(ip || '').trim();
  if (!raw) return '';
  if (raw.startsWith('::ffff:')) return raw.slice('::ffff:'.length);
  if (raw === '::1') return '127.0.0.1';
  return raw;
}

function extractClientIp(req) {
  const xff = String(req.headers?.['x-forwarded-for'] || '').trim();
  const xReal = String(req.headers?.['x-real-ip'] || '').trim();
  const cfIp = String(req.headers?.['cf-connecting-ip'] || '').trim();
  const trueClientIp = String(req.headers?.['true-client-ip'] || '').trim();

  const fromXff = xff
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)[0];

  const preferred = fromXff || xReal || cfIp || trueClientIp || req.ip || req.socket?.remoteAddress || '';
  const ip = normalizeIp(preferred);
  const source = fromXff
    ? 'x-forwarded-for'
    : xReal
      ? 'x-real-ip'
      : cfIp
        ? 'cf-connecting-ip'
        : trueClientIp
          ? 'true-client-ip'
          : req.ip
            ? 'req.ip'
            : 'remoteAddress';

  return {
    ip: ip || 'UNKNOWN',
    source,
    forwardedFor: xff || ''
  };
}

async function writeAuthAudit(req, { userId = null, username = '', eventType, success, message = '', details = {} }) {
  try {
    const ipInfo = extractClientIp(req);
    await withClient(async (client) => {
      await client.query(
        `INSERT INTO auth_audit_log(user_id, username, event_type, success, ip, user_agent, message, details)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
        [
          userId == null ? null : Number(userId),
          String(username || ''),
          String(eventType || ''),
          Boolean(success),
          ipInfo.ip,
          String(req.get?.('user-agent') || ''),
          String(message || ''),
          JSON.stringify({
            ...(details && typeof details === 'object' ? details : {}),
            ipSource: ipInfo.source,
            forwardedFor: ipInfo.forwardedFor
          })
        ]
      );
    });
  } catch {
    // Never break auth flow on audit failure.
  }
}

function signAccessToken(user) {
  return jwt.sign(
    {
      sub: String(user.id),
      username: String(user.username || ''),
      role: String(user.role || 'Operador'),
      isTemporary: Boolean(user.isTemporary),
      expiresAt: user.expiresAt ? String(user.expiresAt) : null
    },
    JWT_SECRET,
    { expiresIn: ACCESS_TOKEN_TTL }
  );
}

function newRefreshToken() {
  return randomBytes(48).toString('base64url');
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function parseTemporaryHours(raw) {
  if (raw == null || String(raw).trim() === '') return null;
  const hours = Number(raw);
  if (!Number.isFinite(hours)) throw badRequest('temporaryHours debe ser numérico', 'INVALID_TEMPORARY_HOURS');
  if (hours <= 0) throw badRequest('temporaryHours debe ser mayor a 0', 'INVALID_TEMPORARY_HOURS');
  if (hours > 24 * 365) throw badRequest('temporaryHours no debe superar 8760 horas (1 año)', 'INVALID_TEMPORARY_HOURS');
  return hours;
}

function parseExpiresAt(raw) {
  if (raw == null || String(raw).trim() === '') return null;
  const d = new Date(String(raw));
  if (Number.isNaN(d.getTime())) throw badRequest('expiresAt inválido', 'INVALID_EXPIRES_AT');
  if (d.getTime() <= Date.now()) throw badRequest('expiresAt debe ser una fecha futura', 'INVALID_EXPIRES_AT');
  return d.toISOString();
}

function parseTemporaryPatch(body, { required = false } = {}) {
  const b = body && typeof body === 'object' ? body : {};
  const hasTemporaryHours = hasOwn(b, 'temporaryHours');
  const hasIsTemporary = hasOwn(b, 'isTemporary');
  const hasExpiresAt = hasOwn(b, 'expiresAt');
  const hasAny = hasTemporaryHours || hasIsTemporary || hasExpiresAt;

  if (!hasAny) {
    if (required) return { isTemporary: false, expiresAt: null, temporaryHours: null };
    return null;
  }

  const temporaryHours = parseTemporaryHours(b.temporaryHours);
  const expiresAt = parseExpiresAt(b.expiresAt);

  let isTemporary = false;
  if (hasIsTemporary) {
    if (typeof b.isTemporary === 'boolean') {
      isTemporary = b.isTemporary;
    } else {
      const v = String(b.isTemporary).trim().toLowerCase();
      isTemporary = v === '1' || v === 'true' || v === 'yes';
    }
  } else {
    isTemporary = temporaryHours != null || expiresAt != null;
  }

  if (!isTemporary) return { isTemporary: false, expiresAt: null, temporaryHours: null };

  if (temporaryHours == null && !expiresAt) {
    throw badRequest('Para usuario temporal debes enviar temporaryHours o expiresAt', 'TEMP_EXPIRATION_REQUIRED');
  }

  const computedExpiresAt = temporaryHours == null ? expiresAt : new Date(Date.now() + temporaryHours * 60 * 60 * 1000).toISOString();
  return {
    isTemporary: true,
    expiresAt: computedExpiresAt,
    temporaryHours
  };
}

async function issueRefreshToken(client, userId, rawToken, req) {
  const ua = String(req.get?.('user-agent') || '');
  const ip = String(req.ip || req.socket?.remoteAddress || '');
  await client.query(
    `INSERT INTO auth_refresh_tokens(user_id, token_hash, expires_at, user_agent, ip)
     VALUES ($1, crypt($2, gen_salt('bf', 10)), NOW() + ($3::text || ' days')::interval, $4, $5)`,
    [userId, rawToken, String(REFRESH_TOKEN_DAYS), ua, ip]
  );
}

async function purgeExpiredTemporaryUsers() {
  return withClient(async (client) => {
    const q = await client.query(
      `DELETE FROM app_users
       WHERE is_temporary = TRUE
         AND expires_at IS NOT NULL
         AND expires_at <= NOW()
       RETURNING id`
    );
    return Number(q.rowCount || 0);
  });
}

export function securityRouter() {
  const r = Router();

  r.post(
    '/auth/login',
    asyncHandler(async (req, res) => {
      await purgeExpiredTemporaryUsers();

      const username = String(req.body?.username || '').trim();
      const password = String(req.body?.password || '');
      if (!username || !password) throw badRequest('username y password son requeridos');

      const out = await withClient(async (client) => {
        const q = await client.query(
          `SELECT
             u.id,
             u.username,
             u.status,
              u.is_temporary AS "isTemporary",
              u.expires_at AS "expiresAt",
              u.password_hash AS "passwordHash",
              r.name AS role
           FROM app_users u
           JOIN roles r ON r.id = u.role_id
           WHERE lower(u.username) = lower($1)
           LIMIT 1`,
          [username]
        );

        const row = q.rows[0];
        if (!row) return { ok: false, reason: 'INVALID_CREDENTIALS' };
        if (String(row.status || '') !== 'Activo') return { ok: false, reason: 'USER_INACTIVE' };
        if (row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now()) return { ok: false, reason: 'USER_EXPIRED' };

        const hash = String(row.passwordHash || '');
        if (!hash) return { ok: false, reason: 'INVALID_CREDENTIALS' };

        const v = await client.query('SELECT crypt($1, $2) = $2 AS ok', [password, hash]);
        const valid = Boolean(v.rows[0]?.ok);
        if (!valid) return { ok: false, reason: 'INVALID_CREDENTIALS' };

        await client.query('UPDATE app_users SET last_login_at = NOW() WHERE id = $1', [row.id]);
        return {
          ok: true,
          user: {
            id: Number(row.id),
            username: String(row.username || ''),
            role: String(row.role || 'Operador'),
            isTemporary: Boolean(row.isTemporary),
            expiresAt: row.expiresAt ? String(row.expiresAt) : null
          }
        };
      });

      if (!out.ok) {
        await writeAuthAudit(req, {
          username,
          eventType: 'login',
          success: false,
          message:
            out.reason === 'USER_INACTIVE'
              ? 'Usuario inactivo'
              : out.reason === 'USER_EXPIRED'
                ? 'Usuario temporal expirado'
                : 'Credenciales inválidas',
          details: { reason: out.reason }
        });
        if (out.reason === 'USER_INACTIVE') throw badRequest('Usuario inactivo. Contacta al administrador.', 'USER_INACTIVE');
        if (out.reason === 'USER_EXPIRED') throw badRequest('Usuario temporal expirado. Solicita renovación.', 'USER_EXPIRED');
        throw badRequest('Credenciales inválidas', 'INVALID_CREDENTIALS');
      }

      const refreshToken = newRefreshToken();
      const accessToken = signAccessToken(out.user);
      await withClient(async (client) => {
        await issueRefreshToken(client, out.user.id, refreshToken, req);
      });

      await writeAuthAudit(req, {
        userId: out.user.id,
        username: out.user.username,
        eventType: 'login',
        success: true,
        message: 'Inicio de sesión exitoso'
      });

      res.json({
        ok: true,
        accessToken,
        refreshToken,
        expiresIn: ACCESS_TOKEN_TTL,
        user: out.user
      });
    })
  );

  r.post(
    '/auth/refresh',
    asyncHandler(async (req, res) => {
      await purgeExpiredTemporaryUsers();

      const refreshToken = String(req.body?.refreshToken || '').trim();
      if (!refreshToken) throw badRequest('refreshToken es requerido');

      const out = await withClient(async (client) => {
        const q = await client.query(
          `SELECT
             t.id,
             t.user_id AS "userId",
             u.username,
             u.status,
              u.is_temporary AS "isTemporary",
              u.expires_at AS "expiresAt",
              r.name AS role
           FROM auth_refresh_tokens t
           JOIN app_users u ON u.id = t.user_id
           JOIN roles r ON r.id = u.role_id
           WHERE t.revoked_at IS NULL
             AND t.expires_at > NOW()
             AND crypt($1, t.token_hash) = t.token_hash
           ORDER BY t.id DESC
           LIMIT 1`,
          [refreshToken]
        );
        const row = q.rows[0];
        if (!row) return { ok: false, reason: 'INVALID_REFRESH_TOKEN' };
        if (String(row.status || '') !== 'Activo') return { ok: false, reason: 'USER_INACTIVE' };
        if (row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now()) return { ok: false, reason: 'USER_EXPIRED' };

        await client.query('UPDATE auth_refresh_tokens SET revoked_at = NOW(), last_used_at = NOW() WHERE id = $1', [row.id]);

        const nextToken = newRefreshToken();
        await issueRefreshToken(client, Number(row.userId), nextToken, req);

        return {
          ok: true,
          user: {
            id: Number(row.userId),
            username: String(row.username || ''),
            role: String(row.role || 'Operador'),
            isTemporary: Boolean(row.isTemporary),
            expiresAt: row.expiresAt ? String(row.expiresAt) : null
          },
          refreshToken: nextToken
        };
      });

      if (!out?.ok) {
        await writeAuthAudit(req, {
          eventType: 'refresh',
          success: false,
          message:
            out?.reason === 'USER_INACTIVE'
              ? 'Usuario inactivo durante refresh'
              : out?.reason === 'USER_EXPIRED'
                ? 'Usuario temporal expirado durante refresh'
                : 'Refresh token inválido o expirado',
          details: { reason: out?.reason || 'INVALID_REFRESH_TOKEN' }
        });
        if (out?.reason === 'USER_INACTIVE') throw badRequest('Usuario inactivo. Contacta al administrador.', 'USER_INACTIVE');
        if (out?.reason === 'USER_EXPIRED') throw badRequest('Usuario temporal expirado. Solicita renovación.', 'USER_EXPIRED');
        throw badRequest('refreshToken inválido o expirado', 'INVALID_REFRESH_TOKEN');
      }

      await writeAuthAudit(req, {
        userId: out.user.id,
        username: out.user.username,
        eventType: 'refresh',
        success: true,
        message: 'Refresh token rotado correctamente'
      });

      const accessToken = signAccessToken(out.user);
      res.json({ ok: true, accessToken, refreshToken: out.refreshToken, expiresIn: ACCESS_TOKEN_TTL, user: out.user });
    })
  );

  r.post(
    '/auth/logout',
    asyncHandler(async (req, res) => {
      const refreshToken = String(req.body?.refreshToken || '').trim();
      if (!refreshToken) {
        res.json({ ok: true });
        return;
      }

      await withClient(async (client) => {
        const q = await client.query(
          `UPDATE auth_refresh_tokens
           SET revoked_at = COALESCE(revoked_at, NOW())
           WHERE revoked_at IS NULL
             AND crypt($1, token_hash) = token_hash
           RETURNING user_id`,
          [refreshToken]
        );

        const userId = q.rows[0]?.user_id ? Number(q.rows[0].user_id) : null;
        await writeAuthAudit(req, {
          userId,
          username: userId ? String(req.auth?.username || '') : '',
          eventType: 'logout',
          success: true,
          message: userId ? 'Sesión cerrada' : 'Logout solicitado sin token activo',
          details: { revokedRows: q.rowCount || 0 }
        });
      });

      res.json({ ok: true });
    })
  );

  r.post(
    '/auth/change-password',
    requireAuth,
    asyncHandler(async (req, res) => {
      const authUserId = Number(req.auth?.userId || 0);
      const username = String(req.body?.username || '').trim();
      const currentPassword = String(req.body?.currentPassword || '');
      const newPassword = String(req.body?.newPassword || '');
      if (!username || !currentPassword || !newPassword) throw badRequest('username, currentPassword y newPassword son requeridos');
      if (currentPassword === newPassword) throw badRequest('La nueva contraseña debe ser distinta a la actual.');

      const policyErr = validatePasswordPolicy(newPassword);
      if (policyErr) throw badRequest(policyErr, 'WEAK_PASSWORD');

      const out = await withClient(async (client) => {
        const q = await client.query('SELECT id, password_hash AS "passwordHash" FROM app_users WHERE lower(username)=lower($1) LIMIT 1', [username]);
        const row = q.rows[0];
        if (!row) return false;
        if (authUserId !== Number(row.id) && String(req.auth?.role || '') !== 'Admin') return false;

        const hash = String(row.passwordHash || '');
        const v = await client.query('SELECT crypt($1, $2) = $2 AS ok', [currentPassword, hash]);
        if (!Boolean(v.rows[0]?.ok)) return false;

        await client.query('UPDATE app_users SET password_hash = crypt($1, gen_salt(\'bf\', 10)) WHERE id = $2', [newPassword, row.id]);
        return true;
      });

      if (!out) {
        await writeAuthAudit(req, {
          userId: authUserId || null,
          username,
          eventType: 'change_password',
          success: false,
          message: 'Cambio de contraseña fallido: credenciales inválidas'
        });
        throw badRequest('Credenciales inválidas', 'INVALID_CREDENTIALS');
      }

      await writeAuthAudit(req, {
        userId: authUserId,
        username,
        eventType: 'change_password',
        success: true,
        message: 'Contraseña actualizada por el usuario'
      });

      res.json({ ok: true });
    })
  );

  // Admin-only security management.
  r.use(requireAuth, requirePermission('users', 'admin'));

  r.get(
    '/roles',
    asyncHandler(async (_req, res) => {
      const out = await withClient(async (client) => {
        const q = await client.query(
          `SELECT
             r.id,
             r.name,
             r.description,
             COALESCE(array_agg(DISTINCT p.module) FILTER (WHERE p.module IS NOT NULL), '{}') AS permissions
           FROM roles r
           LEFT JOIN role_permissions rp ON rp.role_id = r.id
           LEFT JOIN permissions p ON p.id = rp.permission_id
           GROUP BY r.id
           ORDER BY r.id ASC`
        );
        return q.rows.map((row) => ({
          id: row.id,
          name: row.name,
          description: row.description,
          permissions: row.permissions || []
        }));
      });
      res.json(out);
    })
  );

  r.post(
    '/roles',
    asyncHandler(async (req, res) => {
      const name = String(req.body?.name || '').trim();
      const description = String(req.body?.description || '').trim();
      if (!name) throw badRequest('name es requerido');

      const out = await withClient(async (client) => {
        const q = await client.query(
          'INSERT INTO roles(name, description) VALUES ($1::user_role_name, $2) RETURNING id, name, description',
          [name, description]
        );
        return q.rows[0];
      });

      res.status(201).json({ ...out, permissions: [] });
    })
  );

  r.put(
    '/roles/:id',
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) throw badRequest('id inválido');
      const description = String(req.body?.description || '').trim();

      const out = await withClient(async (client) => {
        const q = await client.query('UPDATE roles SET description = $1 WHERE id = $2 RETURNING id', [description, id]);
        return q.rows[0]?.id ?? null;
      });

      if (!out) throw notFound('Rol no encontrado');
      res.json({ ok: true });
    })
  );

  r.get(
    '/auth/audit',
    asyncHandler(async (req, res) => {
      const limit = Math.max(1, Math.min(500, Number(req.query.limit || 100) || 100));
      const eventType = String(req.query.eventType || '').trim();
      const successRaw = String(req.query.success || '').trim();
      const userId = req.query.userId == null ? null : Number(req.query.userId);
      const from = String(req.query.from || '').trim();
      const to = String(req.query.to || '').trim();

      if (req.query.userId != null && !Number.isFinite(userId)) throw badRequest('userId inválido');

      const params = [limit];
      const where = [];

      if (eventType) {
        params.push(eventType);
        where.push(`event_type = $${params.length}`);
      }
      if (successRaw === '1' || successRaw === '0') {
        params.push(successRaw === '1');
        where.push(`success = $${params.length}`);
      }
      if (userId != null) {
        params.push(userId);
        where.push(`user_id = $${params.length}`);
      }
      if (from) {
        params.push(from);
        where.push(`created_at >= $${params.length}::timestamptz`);
      }
      if (to) {
        params.push(to);
        where.push(`created_at <= $${params.length}::timestamptz`);
      }

      const out = await withClient(async (client) => {
        const q = await client.query(
          `SELECT id,
                  user_id AS "userId",
                  username,
                  event_type AS "eventType",
                  success,
                  ip,
                  user_agent AS "userAgent",
                  message,
                  details,
                  created_at::text AS "createdAt"
           FROM auth_audit_log
           ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
           ORDER BY created_at DESC
           LIMIT $1`,
          params
        );
        return q.rows;
      });

      res.json(out);
    })
  );

  r.delete(
    '/roles/:id',
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) throw badRequest('id inválido');

      const out = await withClient(async (client) => {
        const q = await client.query('DELETE FROM roles WHERE id = $1 RETURNING id', [id]);
        return q.rows[0]?.id ?? null;
      });

      if (!out) throw notFound('Rol no encontrado');
      res.json({ ok: true });
    })
  );

  r.get(
    '/permissions',
    asyncHandler(async (_req, res) => {
      const out = await withClient(async (client) => {
        const q = await client.query('SELECT id, module, description, type FROM permissions ORDER BY id ASC');
        return q.rows;
      });
      res.json(out);
    })
  );

  r.get(
    '/users',
    asyncHandler(async (_req, res) => {
      await purgeExpiredTemporaryUsers();

      const out = await withClient(async (client) => {
        const q = await client.query(
          `SELECT
             u.id,
             u.username,
             u.email,
             r.name AS role,
             u.status,
              u.is_temporary AS "isTemporary",
              u.expires_at::text AS "expiresAt",
              u.created_at::date::text AS "createdAt",
              COALESCE(u.last_login_at::date::text, '') AS "lastLogin"
            FROM app_users u
           JOIN roles r ON r.id = u.role_id
           ORDER BY u.id DESC`
        );
        return q.rows;
      });
      res.json(out);
    })
  );

  r.post(
    '/users',
    asyncHandler(async (req, res) => {
      const b = req.body || {};
      const username = String(b.username || '').trim();
      const email = String(b.email || '').trim();
      const role = String(b.role || '').trim();
      const status = String(b.status || 'Activo').trim();
      const password = String(b.password || '');
      const temporaryPatch = parseTemporaryPatch(b, { required: true });
      if (!username || !email || !role || !password) throw badRequest('Campos obligatorios: username, email, role, password');

      const policyErr = validatePasswordPolicy(password);
      if (policyErr) throw badRequest(policyErr, 'WEAK_PASSWORD');

      const out = await withClient(async (client) => {
        const roleRow = await client.query('SELECT id FROM roles WHERE name = $1::user_role_name', [role]);
        const roleId = roleRow.rows[0]?.id;
        if (!roleId) throw badRequest('Rol inválido');

        const q = await client.query(
          `INSERT INTO app_users(username, email, role_id, status, is_temporary, expires_at)
           VALUES ($1, $2, $3, $4::user_status, $5, $6::timestamptz)
           RETURNING id`,
          [username, email, roleId, status, temporaryPatch.isTemporary, temporaryPatch.expiresAt]
        );
        await client.query('UPDATE app_users SET password_hash = crypt($1, gen_salt(\'bf\', 10)) WHERE id = $2', [password, q.rows[0].id]);
        return q.rows[0];
      });

      res.status(201).json(out);

      await writeAuthAudit(req, {
        userId: Number(req.auth?.userId || 0) || null,
        username: String(req.auth?.username || ''),
        eventType: 'create_user',
        success: true,
        message: 'Usuario creado',
        details: {
          targetUsername: username,
          targetRole: role,
          targetStatus: status,
          isTemporary: temporaryPatch.isTemporary,
          expiresAt: temporaryPatch.expiresAt
        }
      });
    })
  );

  r.put(
    '/users/:id',
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) throw badRequest('id inválido');
      const b = req.body || {};
      const username = String(b.username || '').trim();
      const email = String(b.email || '').trim();
      const role = String(b.role || '').trim();
      const status = String(b.status || 'Activo').trim();
      const password = String(b.password || '');
      const temporaryPatch = parseTemporaryPatch(b, { required: false });
      if (!username || !email || !role) throw badRequest('Campos obligatorios: username, email, role');

      if (password) {
        const policyErr = validatePasswordPolicy(password);
        if (policyErr) throw badRequest(policyErr, 'WEAK_PASSWORD');
      }

      const out = await withClient(async (client) => {
        const roleRow = await client.query('SELECT id FROM roles WHERE name = $1::user_role_name', [role]);
        const roleId = roleRow.rows[0]?.id;
        if (!roleId) throw badRequest('Rol inválido');

        const q = await client.query(
          `UPDATE app_users
           SET username = $1,
               email = $2,
               role_id = $3,
               status = $4::user_status,
               is_temporary = COALESCE($6::boolean, is_temporary),
               expires_at = CASE
                 WHEN $6::boolean IS NULL THEN expires_at
                 WHEN $6::boolean = FALSE THEN NULL
                 ELSE $7::timestamptz
               END
           WHERE id = $5
           RETURNING id`,
          [
            username,
            email,
            roleId,
            status,
            id,
            temporaryPatch ? temporaryPatch.isTemporary : null,
            temporaryPatch ? temporaryPatch.expiresAt : null
          ]
        );
        if (q.rows[0]?.id && password) {
          await client.query('UPDATE app_users SET password_hash = crypt($1, gen_salt(\'bf\', 10)) WHERE id = $2', [password, id]);
        }
        return q.rows[0]?.id ?? null;
      });

      if (!out) throw notFound('Usuario no encontrado');

      await writeAuthAudit(req, {
        userId: Number(req.auth?.userId || 0) || null,
        username: String(req.auth?.username || ''),
        eventType: 'update_user',
        success: true,
        message: 'Usuario actualizado',
        details: {
          targetUserId: id,
          targetUsername: username,
          targetRole: role,
          targetStatus: status,
          passwordChanged: Boolean(password),
          isTemporary: temporaryPatch ? temporaryPatch.isTemporary : undefined,
          expiresAt: temporaryPatch ? temporaryPatch.expiresAt : undefined
        }
      });

      res.json({ ok: true });
    })
  );

  r.delete(
    '/users/:id',
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) throw badRequest('id inválido');
      const out = await withClient(async (client) => {
        const q = await client.query('DELETE FROM app_users WHERE id = $1 RETURNING id', [id]);
        return q.rows[0]?.id ?? null;
      });
      if (!out) throw notFound('Usuario no encontrado');

      await writeAuthAudit(req, {
        userId: Number(req.auth?.userId || 0) || null,
        username: String(req.auth?.username || ''),
        eventType: 'delete_user',
        success: true,
        message: 'Usuario eliminado',
        details: { targetUserId: id }
      });

      res.json({ ok: true });
    })
  );

  r.post(
    '/users/:id/reset-password',
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) throw badRequest('id inválido');
      const password = String(req.body?.password || '');
      if (!password) throw badRequest('password es requerido');

      const policyErr = validatePasswordPolicy(password);
      if (policyErr) throw badRequest(policyErr, 'WEAK_PASSWORD');

      const out = await withClient(async (client) => {
        const q = await client.query(
          'UPDATE app_users SET password_hash = crypt($1, gen_salt(\'bf\', 10)) WHERE id = $2 RETURNING id',
          [password, id]
        );
        return q.rows[0]?.id ?? null;
      });

      if (!out) throw notFound('Usuario no encontrado');

      await writeAuthAudit(req, {
        userId: Number(req.auth?.userId || 0) || null,
        username: String(req.auth?.username || ''),
        eventType: 'reset_password',
        success: true,
        message: 'Contraseña restablecida por administrador',
        details: { targetUserId: id }
      });

      res.json({ ok: true });
    })
  );

  return r;
}

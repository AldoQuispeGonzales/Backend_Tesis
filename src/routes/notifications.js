import { Router } from 'express';

import { asyncHandler } from '../middleware/asyncHandler.js';
import { badRequest, notFound, unauthorized } from '../util/httpError.js';
import { withClient } from '../db/pool.js';
import { pushNotificationEvent } from '../util/notificationHub.js';

function resolveUserId(req, rawUserId) {
  const authUserId = Number(req.auth?.userId || 0);
  if (!Number.isFinite(authUserId) || authUserId < 1) throw unauthorized('Token inválido', 'INVALID_TOKEN');

  if (rawUserId == null || rawUserId === '') return authUserId;
  const requested = Number(rawUserId);
  if (!Number.isFinite(requested) || requested < 1) throw badRequest('userId inválido');

  const role = String(req.auth?.role || '');
  if (requested !== authUserId && role !== 'Admin') throw unauthorized('No autorizado para ese userId', 'FORBIDDEN');
  return requested;
}

function toOut(row) {
  const created = row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at || '');
  const readAt = row.read_at instanceof Date ? row.read_at.toISOString() : row.read_at ? String(row.read_at) : null;
  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    message: String(row.message || ''),
    level: String(row.level || 'success'),
    source: String(row.source || ''),
    entityType: String(row.entity_type || ''),
    entityId: String(row.entity_id || ''),
    createdAt: created,
    read: Boolean(row.read_at),
    readAt,
    payload: row.payload || {}
  };
}

export function notificationsRouter() {
  const r = Router();

  r.get(
    '/notifications',
    asyncHandler(async (req, res) => {
      const scopedUserId = resolveUserId(req, req.query.userId);
      const onlyUnread = String(req.query.onlyUnread || '').trim() === '1';
      const limit = Math.max(1, Math.min(200, Number(req.query.limit || 100) || 100));

      const out = await withClient(async (client) => {
        const q = await client.query(
          `SELECT id, user_id, message, level, source, entity_type, entity_id, payload, read_at, created_at
           FROM app_notifications
           WHERE user_id = $1
             AND ($2::boolean = FALSE OR read_at IS NULL)
           ORDER BY created_at DESC
           LIMIT $3`,
          [scopedUserId, onlyUnread, limit]
        );
        return q.rows.map(toOut);
      });

      res.json(out);
    })
  );

  r.post(
    '/notifications/emit',
    asyncHandler(async (req, res) => {
      const b = req.body || {};
      const scopedUserId = resolveUserId(req, b.userId);
      const message = String(b.message || '').trim();
      const level = String(b.level || 'success').trim() || 'success';
      const source = String(b.source || '').trim();
      const entityType = String(b.entityType || '').trim();
      const entityId = String(b.entityId || '').trim();
      const dedupeKey = String(b.dedupeKey || '').trim();
      const payload = b.payload && typeof b.payload === 'object' ? b.payload : {};

      if (!message) throw badRequest('message es requerido');

      const out = await withClient(async (client) => {
        // Validate user exists.
        const u = await client.query('SELECT id FROM app_users WHERE id = $1', [scopedUserId]);
        if (!u.rows[0]) throw badRequest('userId no existe');

        const q = await client.query(
          `INSERT INTO app_notifications(user_id, message, level, source, entity_type, entity_id, dedupe_key, payload)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
           ON CONFLICT (user_id, dedupe_key) WHERE dedupe_key <> ''
           DO UPDATE SET
             message = EXCLUDED.message,
             level = EXCLUDED.level,
             source = EXCLUDED.source,
             entity_type = EXCLUDED.entity_type,
             entity_id = EXCLUDED.entity_id,
             payload = EXCLUDED.payload,
             read_at = NULL,
             created_at = NOW()
           RETURNING id, user_id, message, level, source, entity_type, entity_id, payload, read_at, created_at`,
          [scopedUserId, message, level, source, entityType, entityId, dedupeKey, JSON.stringify(payload)]
        );
        return toOut(q.rows[0]);
      });

      pushNotificationEvent(scopedUserId, 'notification.created', { notification: out });
      res.status(201).json(out);
    })
  );

  r.patch(
    '/notifications/:id/read',
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isFinite(id) || id < 1) throw badRequest('id inválido');
      const userId = resolveUserId(req, req.body?.userId ?? req.query.userId);

      const out = await withClient(async (client) => {
        const q = await client.query(
          `UPDATE app_notifications
           SET read_at = COALESCE(read_at, NOW())
           WHERE id = $1 AND user_id = $2
           RETURNING id, user_id, message, level, source, entity_type, entity_id, payload, read_at, created_at`,
          [id, userId]
        );
        return q.rows[0] ? toOut(q.rows[0]) : null;
      });

      if (!out) throw notFound('Notificación no encontrada');
      pushNotificationEvent(userId, 'notification.read', { id: out.id, readAt: out.readAt });
      res.json(out);
    })
  );

  r.post(
    '/notifications/read-all',
    asyncHandler(async (req, res) => {
      const userId = resolveUserId(req, req.body?.userId ?? req.query.userId);
      const out = await withClient(async (client) => {
        const q = await client.query(
          `UPDATE app_notifications
           SET read_at = NOW()
           WHERE user_id = $1 AND read_at IS NULL
           RETURNING id`,
          [userId]
        );
        return q.rowCount || 0;
      });

      pushNotificationEvent(userId, 'notification.read-all', { count: out });
      res.json({ ok: true, count: out });
    })
  );

  r.delete(
    '/notifications',
    asyncHandler(async (req, res) => {
      const userId = resolveUserId(req, req.query.userId ?? req.body?.userId);
      const scope = String(req.query.scope || req.body?.scope || 'all').trim();
      const onlyRead = scope === 'read';

      const out = await withClient(async (client) => {
        const q = await client.query(
          `DELETE FROM app_notifications
           WHERE user_id = $1
             AND ($2::boolean = FALSE OR read_at IS NOT NULL)
           RETURNING id`,
          [userId, onlyRead]
        );
        return q.rowCount || 0;
      });

      pushNotificationEvent(userId, 'notification.cleared', { scope, count: out });
      res.json({ ok: true, count: out });
    })
  );

  return r;
}

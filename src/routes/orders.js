import { Router } from 'express';

import { asyncHandler } from '../middleware/asyncHandler.js';
import { badRequest, notFound } from '../util/httpError.js';
import { withClient } from '../db/pool.js';

export function ordersRouter() {
  const r = Router();

  r.get(
    '/orders',
    asyncHandler(async (req, res) => {
      const date = String(req.query.date || '').trim();
      const month = String(req.query.month || '').trim();
      const status = String(req.query.status || '').trim();
      const clientId = req.query.clientId == null ? '' : String(req.query.clientId);

      const params = [];
      const where = [];

      if (date) {
        params.push(date);
        where.push(`o.delivery_date = $${params.length}::date`);
      }

      // month: YYYY-MM (loads the whole month, useful for routes dashboard)
      if (month && /^\d{4}-\d{2}$/.test(month)) {
        const y = Number(month.slice(0, 4));
        const m = Number(month.slice(5, 7));
        if (!Number.isFinite(y) || !Number.isFinite(m) || m < 1 || m > 12) throw badRequest('month invlido');
        const start = `${month}-01`;
        const nextMonth = m >= 12 ? `${String(y + 1).padStart(4, '0')}-01-01` : `${String(y).padStart(4, '0')}-${String(m + 1).padStart(2, '0')}-01`;
        params.push(start);
        const startIx = params.length;
        params.push(nextMonth);
        const endIx = params.length;
        where.push(`o.delivery_date >= $${startIx}::date AND o.delivery_date < $${endIx}::date`);
      }
      if (status) {
        params.push(status);
        where.push(`o.status = $${params.length}::order_status`);
      }
      if (clientId) {
        const n = Number(clientId);
        if (Number.isFinite(n)) {
          params.push(n);
          where.push(`o.client_id = $${params.length}`);
        }
      }

      const sql = `
        SELECT
          o.id,
          o.client_id AS "clientId",
          c.name AS "clientName",
          c.document_number AS "clientDocument",
          o.zone,
          o.delivery_address AS "deliveryAddress",
          o.service_type AS "serviceType",
          o.quantity_m3 AS "quantity",
          o.unit_price AS "price",
          o.delivery_date::text AS "deliveryDate",
          o.status,
          v.plate AS "vehicle",
          d.name AS "driver"
        FROM orders o
        JOIN clients c ON c.id = o.client_id
        LEFT JOIN order_assignments oa ON oa.order_id = o.id
        LEFT JOIN vehicles v ON v.id = oa.vehicle_id
        LEFT JOIN drivers d ON d.id = oa.driver_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY o.id DESC
      `;

      const out = await withClient(async (client) => {
        const q = await client.query(sql, params);
        return q.rows;
      });

      res.json(out);
    })
  );

  r.post(
    '/orders',
    asyncHandler(async (req, res) => {
      const b = req.body || {};
      const clientId = Number(b.clientId);
      const zone = String(b.zone || '').trim();
      const deliveryAddress = String(b.deliveryAddress || '').trim();
      const serviceType = String(b.serviceType || '').trim();
      const quantity = Number(b.quantity);
      const price = Number(b.price);
      const deliveryDate = String(b.deliveryDate || '').trim();
      const status = String(b.status || 'Pendiente').trim();

      if (!Number.isFinite(clientId)) throw badRequest('clientId inválido');
      if (!zone || !deliveryAddress || !serviceType || !deliveryDate) throw badRequest('Faltan campos obligatorios');
      if (!Number.isFinite(quantity) || quantity <= 0) throw badRequest('quantity inválida');
      if (!Number.isFinite(price) || price < 0) throw badRequest('price inválida');

      const out = await withClient(async (client) => {
        await client.query('BEGIN');
        try {
          const q = await client.query(
            `INSERT INTO orders(client_id, zone, delivery_address, service_type, quantity_m3, unit_price, delivery_date, status)
             VALUES ($1, $2::zone_type, $3, $4::service_type, $5, $6, $7::date, $8::order_status)
             RETURNING id`,
            [clientId, zone, deliveryAddress, serviceType, quantity, price, deliveryDate, status]
          );
          const id = q.rows[0]?.id;
          await client.query('INSERT INTO order_events(order_id, event_type, message) VALUES ($1, $2, $3)', [
            id,
            'created',
            'Pedido creado'
          ]);
          await client.query('COMMIT');
          return id;
        } catch (e) {
          await client.query('ROLLBACK');
          throw e;
        }
      });

      res.status(201).json({ id: out });
    })
  );

  r.put(
    '/orders/:id',
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) throw badRequest('id inválido');

      const b = req.body || {};
      const clientId = Number(b.clientId);
      const zone = String(b.zone || '').trim();
      const deliveryAddress = String(b.deliveryAddress || '').trim();
      const serviceType = String(b.serviceType || '').trim();
      const quantity = Number(b.quantity);
      const price = Number(b.price);
      const deliveryDate = String(b.deliveryDate || '').trim();
      const status = String(b.status || '').trim();

      const q = await withClient(async (client) => {
        await client.query('BEGIN');
        try {
          const prev = await client.query('SELECT delivery_address AS "deliveryAddress" FROM orders WHERE id = $1', [id]);
          const prevRow = prev.rows[0];
          if (!prevRow) throw notFound('Pedido no encontrado');

          const prevAddress = String(prevRow.deliveryAddress || '').trim();
          const nextAddress = String(deliveryAddress || '').trim();

          const upd = await client.query(
            `UPDATE orders
             SET client_id = $1,
                 zone = $2::zone_type,
                 delivery_address = $3,
                 service_type = $4::service_type,
                 quantity_m3 = $5,
                 unit_price = $6,
                 delivery_date = $7::date,
                 status = $8::order_status
             WHERE id = $9
             RETURNING id`,
            [clientId, zone, deliveryAddress, serviceType, quantity, price, deliveryDate, status, id]
          );

          if (prevAddress !== nextAddress) {
            const msg = prevAddress
              ? `Direccion actualizada: ${prevAddress} -> ${nextAddress}`
              : `Direccion registrada: ${nextAddress}`;

            // Best-effort: never fail the order update because of event logging.
            // Some DBs enforce event_type as enum; use an existing type and isolate with a SAVEPOINT.
            await client.query('SAVEPOINT order_address_event');
            try {
              await client.query('INSERT INTO order_events(order_id, event_type, message) VALUES ($1, $2, $3)', [
                id,
                'status',
                msg
              ]);
              await client.query('RELEASE SAVEPOINT order_address_event');
            } catch {
              await client.query('ROLLBACK TO SAVEPOINT order_address_event');
              await client.query('RELEASE SAVEPOINT order_address_event');
            }
          }

          await client.query('COMMIT');
          return upd.rows[0];
        } catch (e) {
          await client.query('ROLLBACK');
          throw e;
        }
      });

      if (!q) throw notFound('Pedido no encontrado');
      res.json({ ok: true });
    })
  );

  r.delete(
    '/orders/:id',
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) throw badRequest('id inválido');
      const q = await withClient(async (client) => {
        const del = await client.query('DELETE FROM orders WHERE id = $1 RETURNING id', [id]);
        return del.rows[0]?.id ?? null;
      });
      if (!q) throw notFound('Pedido no encontrado');
      res.json({ ok: true });
    })
  );

  r.post(
    '/orders/:id/assign',
    asyncHandler(async (req, res) => {
      const orderId = Number(req.params.id);
      if (!Number.isFinite(orderId)) throw badRequest('id inválido');
      const vehicleId = Number(req.body?.vehicleId);
      const driverId = Number(req.body?.driverId);
      const userId = req.body?.userId == null ? null : Number(req.body.userId);

      if (!Number.isFinite(vehicleId) || !Number.isFinite(driverId)) throw badRequest('vehicleId/driverId inválidos');

      await withClient(async (client) => {
        await client.query('BEGIN');
        try {
          const exists = await client.query('SELECT 1 FROM orders WHERE id = $1', [orderId]);
          if (!exists.rows[0]) throw notFound('Pedido no encontrado');

          await client.query(
            `INSERT INTO order_assignments(order_id, vehicle_id, driver_id, assigned_by_user_id)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (order_id)
             DO UPDATE SET vehicle_id = EXCLUDED.vehicle_id, driver_id = EXCLUDED.driver_id, assigned_at = NOW(), assigned_by_user_id = EXCLUDED.assigned_by_user_id`,
            [orderId, vehicleId, driverId, userId]
          );

          await client.query('INSERT INTO order_events(order_id, event_type, message, created_by_user_id) VALUES ($1, $2, $3, $4)', [
            orderId,
            'assigned',
            'Asignado a vehículo y chofer',
            userId
          ]);

          await client.query('COMMIT');
        } catch (e) {
          await client.query('ROLLBACK');
          throw e;
        }
      });

      res.json({ ok: true });
    })
  );

  r.post(
    '/orders/:id/status',
    asyncHandler(async (req, res) => {
      const orderId = Number(req.params.id);
      if (!Number.isFinite(orderId)) throw badRequest('id inválido');
      const status = String(req.body?.status || '').trim();
      const userId = req.body?.userId == null ? null : Number(req.body.userId);
      if (!status) throw badRequest('status es requerido');

      await withClient(async (client) => {
        await client.query('BEGIN');
        try {
          const upd = await client.query('UPDATE orders SET status = $1::order_status WHERE id = $2 RETURNING id', [status, orderId]);
          if (!upd.rows[0]) throw notFound('Pedido no encontrado');
          await client.query('INSERT INTO order_events(order_id, event_type, message, created_by_user_id) VALUES ($1, $2, $3, $4)', [
            orderId,
            'status',
            `Estado cambiado a ${status}`,
            userId
          ]);
          await client.query('COMMIT');
        } catch (e) {
          await client.query('ROLLBACK');
          throw e;
        }
      });

      res.json({ ok: true });
    })
  );

  r.get(
    '/orders/:id/events',
    asyncHandler(async (req, res) => {
      const orderId = Number(req.params.id);
      if (!Number.isFinite(orderId)) throw badRequest('id inválido');
      const out = await withClient(async (client) => {
        const q = await client.query(
          'SELECT id, event_at AS "eventAt", event_type AS "eventType", message FROM order_events WHERE order_id = $1 ORDER BY event_at ASC, id ASC',
          [orderId]
        );
        return q.rows;
      });
      res.json(out);
    })
  );

  return r;
}

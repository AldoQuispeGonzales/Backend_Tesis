import { Router } from 'express';

import { asyncHandler } from '../middleware/asyncHandler.js';
import { badRequest, notFound } from '../util/httpError.js';
import { pool } from '../db/pool.js';

export function vehiclesRouter() {
  const r = Router();

  r.get(
    '/vehicles',
    asyncHandler(async (_req, res) => {
      const q = await pool.query(
        'SELECT id, plate, capacity_m3 AS "capacity", status, soat_expiration AS "soat", technical_review_expiration AS "technicalReview" FROM vehicles ORDER BY id DESC'
      );
      res.json(q.rows);
    })
  );

  r.post(
    '/vehicles',
    asyncHandler(async (req, res) => {
      const b = req.body || {};
      const plate = String(b.plate || '').trim();
      const capacity = Number(b.capacity);
      const status = String(b.status || 'Disponible').trim();
      const soat = String(b.soat || '').trim();
      const technicalReview = String(b.technicalReview || '').trim();

      if (!plate || !soat || !technicalReview) throw badRequest('Campos obligatorios: plate, soat, technicalReview');
      if (!Number.isFinite(capacity) || capacity <= 0) throw badRequest('capacity inválida');

      const q = await pool.query(
        `INSERT INTO vehicles(plate, capacity_m3, status, soat_expiration, technical_review_expiration)
         VALUES ($1, $2, $3::vehicle_status, $4::date, $5::date)
         RETURNING id, plate, capacity_m3 AS "capacity", status, soat_expiration AS "soat", technical_review_expiration AS "technicalReview"`,
        [plate, capacity, status, soat, technicalReview]
      );
      res.status(201).json(q.rows[0]);
    })
  );

  r.put(
    '/vehicles/:id',
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) throw badRequest('id inválido');

      const b = req.body || {};
      const plate = String(b.plate || '').trim();
      const capacity = Number(b.capacity);
      const status = String(b.status || 'Disponible').trim();
      const soat = String(b.soat || '').trim();
      const technicalReview = String(b.technicalReview || '').trim();

      const q = await pool.query(
        `UPDATE vehicles
         SET plate = $1,
             capacity_m3 = $2,
             status = $3::vehicle_status,
             soat_expiration = $4::date,
             technical_review_expiration = $5::date
         WHERE id = $6
         RETURNING id, plate, capacity_m3 AS "capacity", status, soat_expiration AS "soat", technical_review_expiration AS "technicalReview"`,
        [plate, capacity, status, soat, technicalReview, id]
      );
      if (!q.rows[0]) throw notFound('Vehículo no encontrado');
      res.json(q.rows[0]);
    })
  );

  r.delete(
    '/vehicles/:id',
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) throw badRequest('id inválido');
      const q = await pool.query('DELETE FROM vehicles WHERE id = $1 RETURNING id', [id]);
      if (!q.rows[0]) throw notFound('Vehículo no encontrado');
      res.json({ ok: true });
    })
  );

  return r;
}

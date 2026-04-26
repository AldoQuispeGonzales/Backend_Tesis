import { Router } from 'express';

import { asyncHandler } from '../middleware/asyncHandler.js';
import { badRequest, notFound } from '../util/httpError.js';
import { pool } from '../db/pool.js';

export function driversRouter() {
  const r = Router();

  r.get(
    '/drivers',
    asyncHandler(async (_req, res) => {
      const q = await pool.query('SELECT id, name, dni, license, phone, status FROM drivers ORDER BY id DESC');
      res.json(q.rows);
    })
  );

  r.post(
    '/drivers',
    asyncHandler(async (req, res) => {
      const b = req.body || {};
      const name = String(b.name || '').trim();
      const dni = String(b.dni || '').trim();
      const license = String(b.license || '').trim();
      const phone = String(b.phone || '').trim();
      const status = String(b.status || 'Activo').trim();

      if (!name || !dni || !license || !phone) throw badRequest('Campos obligatorios: name, dni, license, phone');
      if (dni.length !== 8) throw badRequest('DNI debe tener 8 dígitos');

      const q = await pool.query(
        `INSERT INTO drivers(name, dni, license, phone, status)
         VALUES ($1, $2, $3, $4, $5::driver_status)
         RETURNING id, name, dni, license, phone, status`,
        [name, dni, license, phone, status]
      );
      res.status(201).json(q.rows[0]);
    })
  );

  r.put(
    '/drivers/:id',
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) throw badRequest('id inválido');

      const b = req.body || {};
      const name = String(b.name || '').trim();
      const dni = String(b.dni || '').trim();
      const license = String(b.license || '').trim();
      const phone = String(b.phone || '').trim();
      const status = String(b.status || 'Activo').trim();

      const q = await pool.query(
        `UPDATE drivers
         SET name = $1,
             dni = $2,
             license = $3,
             phone = $4,
             status = $5::driver_status
         WHERE id = $6
         RETURNING id, name, dni, license, phone, status`,
        [name, dni, license, phone, status, id]
      );
      if (!q.rows[0]) throw notFound('Chofer no encontrado');
      res.json(q.rows[0]);
    })
  );

  r.delete(
    '/drivers/:id',
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) throw badRequest('id inválido');
      const q = await pool.query('DELETE FROM drivers WHERE id = $1 RETURNING id', [id]);
      if (!q.rows[0]) throw notFound('Chofer no encontrado');
      res.json({ ok: true });
    })
  );

  return r;
}

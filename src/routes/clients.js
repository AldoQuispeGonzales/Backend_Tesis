import { Router } from 'express';

import { asyncHandler } from '../middleware/asyncHandler.js';
import { badRequest, notFound } from '../util/httpError.js';
import { pool } from '../db/pool.js';

export function clientsRouter() {
  const r = Router();

  r.get(
    '/clients',
    asyncHandler(async (_req, res) => {
      const q = await pool.query(
        'SELECT id, document_type AS "documentType", document_number AS "documentNumber", name, address, phone, email, client_type AS "clientType" FROM clients ORDER BY id DESC'
      );
      res.json(q.rows);
    })
  );

  r.post(
    '/clients',
    asyncHandler(async (req, res) => {
      const b = req.body || {};
      const documentType = String(b.documentType || '').trim();
      const documentNumber = String(b.documentNumber || '').trim();
      const name = String(b.name || '').trim();
      const address = String(b.address || '').trim();
      const phone = String(b.phone || '').trim();
      const email = String(b.email || '').trim();
      const clientType = String(b.clientType || '').trim();

      if (!documentType || !documentNumber || !name) throw badRequest('Campos obligatorios: documentType, documentNumber, name');

      const q = await pool.query(
        `INSERT INTO clients(document_type, document_number, name, address, phone, email, client_type)
         VALUES ($1::document_type, $2, $3, $4, $5, $6, $7::client_type)
         RETURNING id, document_type AS "documentType", document_number AS "documentNumber", name, address, phone, email, client_type AS "clientType"`,
        [documentType, documentNumber, name, address, phone, email, clientType]
      );
      res.status(201).json(q.rows[0]);
    })
  );

  r.put(
    '/clients/:id',
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) throw badRequest('id inválido');

      const b = req.body || {};
      const documentType = String(b.documentType || '').trim();
      const documentNumber = String(b.documentNumber || '').trim();
      const name = String(b.name || '').trim();
      const address = String(b.address || '').trim();
      const phone = String(b.phone || '').trim();
      const email = String(b.email || '').trim();
      const clientType = String(b.clientType || '').trim();

      const q = await pool.query(
        `UPDATE clients
         SET document_type = $1::document_type,
             document_number = $2,
             name = $3,
             address = $4,
             phone = $5,
             email = $6,
             client_type = $7::client_type
         WHERE id = $8
         RETURNING id, document_type AS "documentType", document_number AS "documentNumber", name, address, phone, email, client_type AS "clientType"`,
        [documentType, documentNumber, name, address, phone, email, clientType, id]
      );
      if (!q.rows[0]) throw notFound('Cliente no encontrado');
      res.json(q.rows[0]);
    })
  );

  r.delete(
    '/clients/:id',
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) throw badRequest('id inválido');
      const q = await pool.query('DELETE FROM clients WHERE id = $1 RETURNING id', [id]);
      if (!q.rows[0]) throw notFound('Cliente no encontrado');
      res.json({ ok: true });
    })
  );

  return r;
}

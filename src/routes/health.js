import { Router } from 'express';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { pool } from '../db/pool.js';

export function healthRouter() {
  const r = Router();
  r.get(
    '/health',
    asyncHandler(async (_req, res) => {
      await pool.query('SELECT 1');
      res.json({ ok: true });
    })
  );
  return r;
}

import { Router } from 'express';

export function publicConfigRouter() {
  const r = Router();

  r.get('/public/config', (_req, res) => {
    const mapboxPublicToken = String(process.env.MAPBOX_PUBLIC_TOKEN || '').trim();
    res.json({
      ok: true,
      mapboxPublicToken: mapboxPublicToken || null
    });
  });

  return r;
}

import { Router } from 'express';

import { asyncHandler } from '../middleware/asyncHandler.js';
import { badRequest } from '../util/httpError.js';

function requireToken() {
  const token = (process.env.APISPERU_TOKEN || '').trim();
  if (!token) {
    const err = new Error('Falta APISPERU_TOKEN en el backend (.env).');
    err.statusCode = 500;
    throw err;
  }
  return token;
}

async function fetchJson(url) {
  const res = await fetch(url, { method: 'GET' });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { ok: res.ok, status: res.status, data, rawText: text };
}

function extractApiPeruMessage(payload, rawText) {
  if (payload && typeof payload === 'object') {
    const m = payload.message || payload.mensaje || payload.error;
    if (typeof m === 'string' && m.trim()) return m.trim();
  }
  if (typeof rawText === 'string' && rawText.trim()) return rawText.trim();
  return 'Error consultando API externa.';
}

export function lookupRouter() {
  const r = Router();

  r.get(
    '/lookup/dni/:dni',
    asyncHandler(async (req, res) => {
      const dni = String(req.params.dni || '').trim();
      if (!/^\d{8}$/.test(dni)) throw badRequest('DNI inválido (debe tener 8 dígitos).');

      const token = requireToken();
      const url = `https://dniruc.apisperu.com/api/v1/dni/${encodeURIComponent(dni)}?token=${encodeURIComponent(token)}`;
      const out = await fetchJson(url);

      if (!out.ok) {
        const message = extractApiPeruMessage(out.data, out.rawText);
        // Si el servicio externo cae o responde error, lo tratamos como Bad Gateway.
        return res.status(502).json({
          ok: false,
          error: 'APISPERU_ERROR',
          upstreamStatus: out.status,
          message
        });
      }

      const d = out.data || {};
      const nombres = String(d.nombres || '').trim();
      const apPat = String(d.apellidoPaterno || '').trim();
      const apMat = String(d.apellidoMaterno || '').trim();
      const name = [nombres, apPat, apMat].filter(Boolean).join(' ').trim();

      res.json({
        ok: true,
        normalized: {
          documentType: 'DNI',
          documentNumber: dni,
          name,
          address: ''
        },
        raw: d
      });
    })
  );

  r.get(
    '/lookup/ruc/:ruc',
    asyncHandler(async (req, res) => {
      const ruc = String(req.params.ruc || '').trim();
      if (!/^\d{11}$/.test(ruc)) throw badRequest('RUC inválido (debe tener 11 dígitos).');

      const token = requireToken();
      const url = `https://dniruc.apisperu.com/api/v1/ruc/${encodeURIComponent(ruc)}?token=${encodeURIComponent(token)}`;
      const out = await fetchJson(url);

      if (!out.ok) {
        const message = extractApiPeruMessage(out.data, out.rawText);
        return res.status(502).json({
          ok: false,
          error: 'APISPERU_ERROR',
          upstreamStatus: out.status,
          message
        });
      }

      const d = out.data || {};
      const name = String(d.razonSocial || d.nombre || '').trim();
      const address = String(d.direccion || '').trim();

      res.json({
        ok: true,
        normalized: {
          documentType: 'RUC',
          documentNumber: ruc,
          name,
          address
        },
        raw: d
      });
    })
  );

  return r;
}

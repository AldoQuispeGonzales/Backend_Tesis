import { Router } from 'express';

import { asyncHandler } from '../middleware/asyncHandler.js';
import { badRequest } from '../util/httpError.js';

function parseGoogleMapsUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;

  // Prefer the pinned place coords (!3d/!4d) over the camera center (@lat,lng).
  // In many share links, the @ coords can be offset from the actual place.
  const bangRe = /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/g;
  let lastBang = null;
  for (;;) {
    const m = bangRe.exec(raw);
    if (!m) break;
    lastBang = m;
  }
  if (lastBang) {
    const lat = Number(lastBang[1]);
    const lng = Number(lastBang[2]);
    if (Number.isFinite(lat) && Number.isFinite(lng)) return { kind: 'latlng', lat, lng };
  }

  const at = raw.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
  if (at) {
    const lat = Number(at[1]);
    const lng = Number(at[2]);
    if (Number.isFinite(lat) && Number.isFinite(lng)) return { kind: 'latlng', lat, lng };
  }

  // query params
  try {
    const u = new URL(raw);
    const q = u.searchParams.get('q') || u.searchParams.get('query') || u.searchParams.get('destination');
    if (q) return { kind: 'query', query: q };
  } catch {
    // not a URL
  }

  return null;
}

export function mapsRouter() {
  const r = Router();

  // Expands Google short links (maps.app.goo.gl) server-side (no CORS),
  // and returns the final URL plus any parsed coords/query.
  r.post(
    '/maps/resolve',
    asyncHandler(async (req, res) => {
      const url = String(req.body?.url || '').trim();
      if (!url) throw badRequest('url es requerido');

      let finalUrl = url;
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000);

        const resp = await fetch(url, {
          method: 'GET',
          redirect: 'follow',
          signal: controller.signal,
          headers: {
            // Some providers behave differently without a UA.
            'user-agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36'
          }
        });

        clearTimeout(timeout);
        if (resp?.url) finalUrl = resp.url;
      } catch {
        // Best effort: return the original.
        finalUrl = url;
      }

      res.json({
        ok: true,
        finalUrl,
        parsed: parseGoogleMapsUrl(finalUrl)
      });
    })
  );

  return r;
}

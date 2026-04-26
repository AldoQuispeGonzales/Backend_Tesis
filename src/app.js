import cors from 'cors';
import express from 'express';
import swaggerUi from 'swagger-ui-express';

import { errorHandler } from './middleware/errorHandler.js';
import { routes } from './routes/index.js';
import { openapi } from './openapi.js';

const LOCALHOST_ORIGIN = /^http:\/\/localhost:(\d+)$/;

function parseOriginList(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  if (value === '*') return true;
  return value
    .split(',')
    .map((s) => s.trim().replace(/\/$/, '').toLowerCase())
    .filter(Boolean);
}

function getRequestHost(req) {
  const xfh = String(req.headers?.['x-forwarded-host'] || '').trim();
  const directHost = String(req.get?.('host') || '').trim();
  const first = (xfh || directHost).split(',')[0].trim();
  return first.toLowerCase();
}

function isSameHostOrigin(origin, req) {
  try {
    const originUrl = new URL(String(origin));
    return originUrl.host.toLowerCase() === getRequestHost(req);
  } catch {
    return false;
  }
}

export function createApp() {
  const app = express();

  app.disable('x-powered-by');
  // Allow correct client IP resolution behind reverse proxy/load balancer.
  // Set TRUST_PROXY=1 (or true) in production when applicable.
  const trustProxy = String(process.env.TRUST_PROXY || '').trim().toLowerCase();
  if (trustProxy === '1' || trustProxy === 'true') {
    app.set('trust proxy', 1);
  }
  // Certificate uploads (base64) can be a few MB.
  app.use(express.json({ limit: '25mb' }));

  const nodeEnv = String(process.env.NODE_ENV || '').trim().toLowerCase();
  const isProd = nodeEnv === 'production';
  const configuredOrigin = parseOriginList(process.env.CORS_ORIGIN);

  app.use((req, res, next) => {
    const corsOptions = {
      credentials: false,
      origin(origin, callback) {
        if (!origin) {
          callback(null, true);
          return;
        }

        if (configuredOrigin === true) {
          callback(null, true);
          return;
        }

        if (Array.isArray(configuredOrigin)) {
          callback(null, configuredOrigin.includes(String(origin).trim().replace(/\/$/, '').toLowerCase()));
          return;
        }

        if (!isProd) {
          callback(null, LOCALHOST_ORIGIN.test(origin));
          return;
        }

        callback(null, isSameHostOrigin(origin, req));
      }
    };

    cors(corsOptions)(req, res, next);
  });

  // Swagger
  app.get('/openapi.json', (_req, res) => res.json(openapi));
  app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(openapi, { explorer: true }));

  app.use('/api', routes());

  app.use(errorHandler);
  return app;
}

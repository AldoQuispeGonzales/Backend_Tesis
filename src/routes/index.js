import { Router } from 'express';

import { healthRouter } from './health.js';
import { documentSeriesRouter } from './documentSeries.js';
import { clientsRouter } from './clients.js';
import { vehiclesRouter } from './vehicles.js';
import { driversRouter } from './drivers.js';
import { ordersRouter } from './orders.js';
import { billingRouter } from './billing.js';
import { configRouter } from './config.js';
import { securityRouter } from './security.js';
import { lookupRouter } from './lookup.js';
import { mapsRouter } from './maps.js';
import { reportsRouter } from './reports.js';
import { notificationsRouter } from './notifications.js';
import { publicConfigRouter } from './publicConfig.js';
import { requireAuth, requireUserActive, authorizeByPolicy } from '../middleware/authz.js';

export function routes() {
  const r = Router();
  r.use(healthRouter());
  // Security router exposes auth endpoints publicly and protects admin sections internally.
  r.use(securityRouter());
  r.use(publicConfigRouter());

  // All other APIs require authentication + permission policy.
  r.use(requireAuth);
  r.use(requireUserActive);
  r.use(authorizeByPolicy);

  r.use(documentSeriesRouter());
  r.use(mapsRouter());
  r.use(lookupRouter());
  r.use(clientsRouter());
  r.use(vehiclesRouter());
  r.use(driversRouter());
  r.use(ordersRouter());
  r.use(notificationsRouter());
  r.use(reportsRouter());
  r.use(billingRouter());
  r.use(configRouter());
  return r;
}

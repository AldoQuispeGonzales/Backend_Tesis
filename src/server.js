import 'dotenv/config';

import { createServer } from 'node:http';
import { createApp } from './app.js';
import { ensureSchema } from './db/ensureSchema.js';
import { initNotificationWs } from './util/notificationHub.js';

const PORT = Number(process.env.PORT || 3000);
const HOST = String(process.env.HOST || '0.0.0.0').trim() || '0.0.0.0';

function ensureProductionConfig() {
  const isProd = String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production';
  if (!isProd) return;

  const jwtSecret = String(process.env.JWT_SECRET || '').trim();
  if (!jwtSecret || jwtSecret === 'dev_jwt_secret_change_me') {
    throw new Error('JWT_SECRET es obligatorio en producción y no puede usar el valor por defecto.');
  }
}

ensureProductionConfig();

const app = createApp();
const server = createServer(app);

await ensureSchema();
initNotificationWs(server);

server.listen(PORT, HOST, () => {
  const protocol = String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production' ? 'https' : 'http';
  console.log(`API listening on ${protocol}://${HOST}:${PORT}`);
});

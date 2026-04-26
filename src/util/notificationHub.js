import { WebSocketServer } from 'ws';
import { URL } from 'node:url';

let wss = null;
const clientsByUser = new Map();

function addClient(userId, ws) {
  const key = Number(userId);
  if (!Number.isFinite(key)) return;
  if (!clientsByUser.has(key)) clientsByUser.set(key, new Set());
  clientsByUser.get(key).add(ws);
}

function removeClient(userId, ws) {
  const key = Number(userId);
  const set = clientsByUser.get(key);
  if (!set) return;
  set.delete(ws);
  if (!set.size) clientsByUser.delete(key);
}

function send(ws, event) {
  try {
    if (ws.readyState === 1) ws.send(JSON.stringify(event));
  } catch {
    // ignore
  }
}

export function initNotificationWs(server) {
  if (wss) return wss;

  wss = new WebSocketServer({ server, path: '/ws/notifications' });
  wss.on('connection', (ws, req) => {
    let userId = 1;
    try {
      const u = new URL(req.url || '', 'http://localhost');
      const q = Number(u.searchParams.get('userId') || 1);
      if (Number.isFinite(q) && q > 0) userId = q;
    } catch {
      // default userId = 1
    }

    addClient(userId, ws);
    send(ws, { type: 'notifications.connected', userId, at: new Date().toISOString() });

    ws.on('close', () => removeClient(userId, ws));
    ws.on('error', () => removeClient(userId, ws));
  });

  return wss;
}

export function pushNotificationEvent(userId, type, payload) {
  const key = Number(userId);
  if (!Number.isFinite(key)) return;
  const set = clientsByUser.get(key);
  if (!set?.size) return;
  const event = { type, ...payload };
  for (const ws of set) send(ws, event);
}

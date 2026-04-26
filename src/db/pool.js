import pg from 'pg';

import { URL } from 'node:url';

const { Pool } = pg;

function resolveSslConfig({ databaseUrl }) {
  const explicitMode = String(process.env.PGSSLMODE || '').trim().toLowerCase();
  const modeFromUrl = (() => {
    if (!databaseUrl) return '';
    try {
      const u = new URL(databaseUrl);
      return String(u.searchParams.get('sslmode') || '').trim().toLowerCase();
    } catch {
      return '';
    }
  })();

  const mode = explicitMode || modeFromUrl;
  if (mode === 'disable' || mode === 'off' || mode === 'false' || mode === '0') return false;
  if (mode === 'no-verify') return { rejectUnauthorized: false };
  if (mode === 'require' || mode === 'prefer' || mode === 'verify-ca' || mode === 'verify-full') {
    return { rejectUnauthorized: true };
  }

  const isProd = String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production';
  return isProd ? { rejectUnauthorized: true } : false;
}

export const pool = new Pool(
  (() => {
    const databaseUrl = (process.env.DATABASE_URL || '').trim();
    const envPassword = String(process.env.PGPASSWORD ?? '');
    const ssl = resolveSslConfig({ databaseUrl });

    if (databaseUrl) {
      // pg will throw if password is undefined (SCRAM). Ensure it is a string.
      try {
        const u = new URL(databaseUrl);
        const urlPassword = String(u.password || '');
        return {
          connectionString: databaseUrl,
          // Use a callback so empty-string passwords don't get coerced to null by pg.
          password: () => String(urlPassword || envPassword),
          ssl
        };
      } catch {
        // If DATABASE_URL isn't a valid URL, fall back to connectionString only.
        return { connectionString: databaseUrl, password: () => String(envPassword), ssl };
      }
    }

    return {
      host: process.env.PGHOST || '127.0.0.1',
      port: Number(process.env.PGPORT || 5432),
      user: process.env.PGUSER || 'postgres',
      // Use callback for the same reason as above.
      password: () => String(envPassword),
      database: process.env.PGDATABASE || 'Sistema_Transporte',
      ssl
    };
  })()
);

export async function withClient(fn) {
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

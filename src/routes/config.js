import { Router } from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { asyncHandler } from '../middleware/asyncHandler.js';
import { badRequest } from '../util/httpError.js';
import { withClient } from '../db/pool.js';
import { getCompanyId } from '../db/company.js';

function safeFileName(input) {
  const raw = String(input || '').trim();
  if (!raw) return 'certificado.pfx';

  const noMarks = raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const cleaned = noMarks.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim();
  return cleaned.slice(0, 120) || 'certificado.pfx';
}

const execFileAsync = promisify(execFile);

async function readPfxExpirationDate(filePath, password) {
  const p = String(filePath || '').trim();
  const pw = String(password || '');
  if (!p) return null;

  // Windows-only approach (repo is running on win32): use .NET X509Certificate2Collection
  // to import PKCS#12 with password. Returns YYYY-MM-DD.
  // Note: Get-PfxCertificate -Password is not available on some PowerShell builds.
  const ps =
    "$ErrorActionPreference='Stop';" +
    "$p=$args[0]; $pw=$args[1];" +
    "try {" +
    "  $k=[System.Security.Cryptography.X509Certificates.X509KeyStorageFlags];" +
    "  $flagsList=@(" +
    "    $k::DefaultKeySet," +
    "    $k::UserKeySet," +
    "    ($k::UserKeySet -bor $k::PersistKeySet)," +
    "    ($k::UserKeySet -bor $k::Exportable)," +
    "    $k::MachineKeySet," +
    "    ($k::MachineKeySet -bor $k::PersistKeySet)," +
    "    ($k::MachineKeySet -bor $k::Exportable)" +
    "  );" +
    "  $cert=$null;" +
    "  $lastErr=$null;" +
    "  foreach($f in $flagsList){" +
    "    try { $cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($p,$pw,$f); break } catch { $lastErr=$_.Exception.Message }" +
    "  }" +
    "  if(-not $cert){ throw $lastErr }" +
    "  $exp=$cert.NotAfter.ToString('yyyy-MM-dd');" +
    "  @{ ok=$true; expiration=$exp } | ConvertTo-Json -Compress;" +
    "} catch {" +
    "  @{ ok=$false; error=$_.Exception.Message } | ConvertTo-Json -Compress;" +
    "}";

  const parseDateFromText = (text) => {
    const t = String(text || '');
    const iso = t.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
    if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;

    // certutil output varies by OS language. Try common markers.
    const line =
      t.split(/\r?\n/)
        .find((l) => /notafter|no\s+despu/i.test(l)) ||
      '';
    const m = line.match(/(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/);
    if (!m) return null;
    let a = Number(m[1]);
    let b = Number(m[2]);
    let y = Number(m[3]);
    if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(y)) return null;
    if (y < 100) y = 2000 + y;

    // Peru typically uses D/M/Y. If values look like M/D/Y, swap.
    let day = a;
    let month = b;
    if (a <= 12 && b > 12) {
      // likely M/D
      day = b;
      month = a;
    }

    const mm = String(month).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    const yyyy = String(y).padStart(4, '0');
    return `${yyyy}-${mm}-${dd}`;
  };

  let psErr = '';

  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps, p, pw],
      { timeout: 8000, windowsHide: true }
    );
    const out = String(stdout || '').trim();
    let data = null;
    try {
      data = out ? JSON.parse(out) : null;
    } catch {
      data = null;
    }
    const exp = String(data?.expiration || '').trim();
    if (data?.ok && /^\d{4}-\d{2}-\d{2}$/.test(exp)) return exp;
    psErr = String(data?.error || '').trim();
  } catch (e) {
    psErr = String(e?.message || e || '').trim();
  }

  // Fallback: certutil (present on Windows).
  try {
    const { stdout } = await execFileAsync('certutil.exe', ['-dump', '-p', pw, p], { timeout: 8000, windowsHide: true });
    const exp = parseDateFromText(stdout);
    if (exp && /^\d{4}-\d{2}-\d{2}$/.test(exp)) return exp;
    const ce = parseDateFromText(String(stdout || ''));
    if (ce) return ce;
    return psErr ? `__ERR__:${psErr}` : null;
  } catch (e) {
    const ce = String(e?.message || e || '').trim();
    const combined = [psErr, ce].filter(Boolean).join(' | ');
    if (combined) {
      try {
        // eslint-disable-next-line no-console
        console.error('PFX expiration read failed:', combined);
      } catch {
        // ignore
      }
    }
    return combined ? `__ERR__:${combined}` : null;
  }
}

export function configRouter() {
  const r = Router();

  const normalizeCompany = (row) => ({
    name: String(row?.name || '').trim(),
    ruc: String(row?.ruc || '').trim(),
    address: String(row?.address || '').trim(),
    ubigeo: String(row?.ubigeo || '').trim(),
    phone: String(row?.phone || '').trim(),
    email: String(row?.email || '').trim(),
    urbanizacion: String(row?.urbanizacion || '').trim(),
    distrito: String(row?.distrito || '').trim(),
    provincia: String(row?.provincia || '').trim(),
    departamento: String(row?.departamento || '').trim()
  });

  const isCompanyConfigured = (c) =>
    Boolean(c.name || c.ruc || c.address || c.ubigeo || c.distrito || c.provincia || c.departamento || c.phone || c.email);

  const companyEquals = (a, b) =>
    a.name === b.name &&
    a.ruc === b.ruc &&
    a.address === b.address &&
    a.ubigeo === b.ubigeo &&
    a.phone === b.phone &&
    a.email === b.email &&
    a.urbanizacion === b.urbanizacion &&
    a.distrito === b.distrito &&
    a.provincia === b.provincia &&
    a.departamento === b.departamento;

  const ADMIN_PASSWORD_FALLBACK = 'AluQen+';
  const verifyAdminPassword = async (client, rawPassword) => {
    const password = String(rawPassword || '').trim();
    if (!password) return false;

    // Explicit fallback requested by business rule.
    if (password === ADMIN_PASSWORD_FALLBACK) return true;

    // Also support DB-stored hash validation when available.
    try {
      const q = await client.query('SELECT check_series_admin_password($1) AS ok', [password]);
      return Boolean(q.rows[0]?.ok);
    } catch {
      return false;
    }
  };

  r.get(
    '/config/company',
    asyncHandler(async (req, res) => {
      const companyRuc = String(req.query.companyRuc || '').trim();
      const out = await withClient(async (client) => {
        const companyId = await getCompanyId(client, companyRuc);
        const q = await client.query(
          'SELECT id, name, ruc, address, ubigeo, phone, email, urbanizacion, distrito, provincia, departamento FROM company WHERE id = $1',
          [companyId]
        );
        return q.rows[0] || null;
      });
      res.json(out);
    })
  );

  r.put(
    '/config/company',
    asyncHandler(async (req, res) => {
      const b = req.body || {};
      const companyRuc = b.companyRuc == null ? '' : String(b.companyRuc);
      const name = String(b.name || '').trim();
      const ruc = String(b.ruc || '').trim();
      const address = String(b.address || '').trim();
      const ubigeo = String(b.ubigeo || '').trim();
      const phone = String(b.phone || '').trim();
      const email = String(b.email || '').trim();
      const urbanizacion = String(b.urbanizacion || '').trim();
      const distrito = String(b.distrito || '').trim();
      const provincia = String(b.provincia || '').trim();
      const departamento = String(b.departamento || '').trim();
      const password = String(b.password || '');

      if (!name || !ruc || !address) throw badRequest('Campos obligatorios: name, ruc, address');
      if (ubigeo && !/^\d{6}$/.test(ubigeo)) throw badRequest('ubigeo debe tener 6 dígitos (ej: 150101)');

      await withClient(async (client) => {
        const companyId = await getCompanyId(client, companyRuc);

        const prevQ = await client.query(
          'SELECT name, ruc, address, ubigeo, phone, email, urbanizacion, distrito, provincia, departamento FROM company WHERE id = $1',
          [companyId]
        );
        const prev = normalizeCompany(prevQ.rows[0] || {});
        const next = normalizeCompany({ name, ruc, address, ubigeo, phone, email, urbanizacion, distrito, provincia, departamento });

        // Lock once configured: require password only when changing existing configured values.
        if (isCompanyConfigured(prev) && !companyEquals(prev, next)) {
          const ok = await verifyAdminPassword(client, password);
          if (!ok) {
            throw badRequest(
              'PASSWORD_REQUIRED: Esta empresa ya está configurada. Para editar, ingresa el password administrador.',
              'PASSWORD_REQUIRED'
            );
          }
        }

        await client.query(
          `UPDATE company
           SET name = $1, ruc = $2, address = $3, ubigeo = $4, phone = $5, email = $6,
               urbanizacion = $7, distrito = $8, provincia = $9, departamento = $10
           WHERE id = $11`,
          [name, ruc, address, ubigeo, phone, email, urbanizacion, distrito, provincia, departamento, companyId]
        );
      });

      res.json({ ok: true });
    })
  );

  r.post(
    '/config/company/unlock',
    asyncHandler(async (req, res) => {
      const password = String(req.body?.password || '');
      if (!password) throw badRequest('password es requerido');

      const out = await withClient(async (client) => verifyAdminPassword(client, password));

      if (!out) throw badRequest('Password inválido', 'INVALID_PASSWORD');
      res.json({ ok: true });
    })
  );

  r.get(
    '/config/igv',
    asyncHandler(async (req, res) => {
      const companyRuc = String(req.query.companyRuc || '').trim();
      const out = await withClient(async (client) => {
        const companyId = await getCompanyId(client, companyRuc);
        const q = await client.query(
          'SELECT igv_rate AS "igvRate", effective_from AS "effectiveFrom" FROM tax_config WHERE company_id = $1 ORDER BY effective_from DESC, id DESC LIMIT 1',
          [companyId]
        );
        return q.rows[0] || { igvRate: 18 };
      });
      res.json(out);
    })
  );

  r.put(
    '/config/igv',
    asyncHandler(async (req, res) => {
      const companyRuc = req.body?.companyRuc == null ? '' : String(req.body.companyRuc);
      const igvRate = Number(req.body?.igvRate);
      if (!Number.isFinite(igvRate) || igvRate < 0 || igvRate > 100) throw badRequest('igvRate debe estar entre 0 y 100');

      await withClient(async (client) => {
        const companyId = await getCompanyId(client, companyRuc);
        await client.query('INSERT INTO tax_config(company_id, igv_rate, effective_from) VALUES ($1, $2, CURRENT_DATE)', [
          companyId,
          igvRate
        ]);
      });
      res.json({ ok: true });
    })
  );

  r.get(
    '/config/certificate',
    asyncHandler(async (req, res) => {
      const companyRuc = String(req.query.companyRuc || '').trim();
      const out = await withClient(async (client) => {
        const companyId = await getCompanyId(client, companyRuc);
        const q = await client.query(
          "SELECT path, to_char(expiration, 'YYYY-MM-DD') AS expiration FROM certificate_config WHERE company_id = $1 ORDER BY id DESC LIMIT 1",
          [companyId]
        );
        return q.rows[0] || null;
      });
      res.json(out);
    })
  );

  r.put(
    '/config/certificate',
    asyncHandler(async (req, res) => {
      const companyRuc = req.body?.companyRuc == null ? '' : String(req.body.companyRuc);
      const path = String(req.body?.path || '').trim();
      const password = String(req.body?.password || '');
      const expiration = req.body?.expiration == null ? null : String(req.body.expiration);
      if (!path) throw badRequest('path es requerido');

      await withClient(async (client) => {
        const companyId = await getCompanyId(client, companyRuc);
        await client.query(
          'INSERT INTO certificate_config(company_id, path, password, expiration) VALUES ($1, $2, $3, $4::date)',
          [companyId, path, password, expiration]
        );
      });
      res.json({ ok: true });
    })
  );

  r.post(
    '/config/certificate/upload',
    asyncHandler(async (req, res) => {
      const companyRuc = req.body?.companyRuc == null ? '' : String(req.body.companyRuc);
      const fileName = safeFileName(req.body?.fileName);
      const base64 = String(req.body?.base64 || '').trim();
      const passwordIn = req.body?.password == null ? '' : String(req.body.password);

      if (!base64) throw badRequest('base64 es requerido');
      if (!/\.pfx$/i.test(fileName)) throw badRequest('Solo se permite .pfx');

      const bytes = Buffer.from(base64, 'base64');
      if (!bytes.length) throw badRequest('Archivo vacio');

      const systemDir = (process.env.SUNAT_SYSTEM_DIR || 'C:\\Sunat - Sistema').trim() || 'C:\\Sunat - Sistema';
      const certDir = path.join(systemDir, 'Certificado Digital');
      await fs.mkdir(certDir, { recursive: true });

      const out = await withClient(async (client) => {
        const companyId = await getCompanyId(client, companyRuc);

        // Keep the original name as requested.
        const outName = fileName;
        const outPath = path.join(certDir, outName);
        const tmpPath = `${outPath}.tmp`;

        // Read previous config to remove old file (if any).
        const prev = await client.query(
          'SELECT path, password, expiration FROM certificate_config WHERE company_id = $1 ORDER BY id DESC LIMIT 1',
          [companyId]
        );
        const prevRow = prev.rows[0] || null;
        const prevPath = prevRow?.path ? String(prevRow.path) : '';

        // Write to temp first; only replace current cert if we can read it.
        await fs.writeFile(tmpPath, bytes);

        const expiration = await readPfxExpirationDate(tmpPath, passwordIn);
        if (!expiration || String(expiration).startsWith('__ERR__:')) {
          try {
            await fs.unlink(tmpPath);
          } catch {
            // ignore
          }
          throw badRequest('No se pudo leer la fecha de vencimiento del .pfx. Verifica la contraseña.', 'PFX_INVALID');
        }

        // Delete old file if it lives in our managed folder and isn't the same target.
        try {
          if (prevPath) {
            const prevAbs = path.resolve(prevPath);
            const managedRoot = path.resolve(certDir);
            if (prevAbs.startsWith(managedRoot) && path.resolve(outPath) !== prevAbs) {
              await fs.unlink(prevAbs);
            }
          }
        } catch {
          // Ignore missing/locked.
        }

        // Replace existing certificate file.
        try {
          await fs.unlink(outPath);
        } catch {
          // ignore
        }
        await fs.rename(tmpPath, outPath);

        const password = passwordIn;

        await client.query(
          'INSERT INTO certificate_config(company_id, path, password, expiration) VALUES ($1, $2, $3, $4::date)',
          [companyId, outPath, password, expiration]
        );

        return { outPath, expiration };
      });

      res.status(201).json({ ok: true, path: out.outPath, folder: certDir, expiration: out.expiration });
    })
  );

  r.get(
    '/config/sunat',
    asyncHandler(async (req, res) => {
      const companyRuc = String(req.query.companyRuc || '').trim();
      const out = await withClient(async (client) => {
        const companyId = await getCompanyId(client, companyRuc);
        let q;
        try {
          q = await client.query(
            'SELECT environment, endpoint, token, sol_user AS "solUser", sol_password AS "solPass" FROM sunat_config WHERE company_id = $1 ORDER BY id DESC LIMIT 1',
            [companyId]
          );
        } catch (e) {
          if (e?.code === '42703') {
            await client.query("ALTER TABLE sunat_config ADD COLUMN IF NOT EXISTS sol_user TEXT NOT NULL DEFAULT ''");
            await client.query("ALTER TABLE sunat_config ADD COLUMN IF NOT EXISTS sol_password TEXT NOT NULL DEFAULT ''");
            q = await client.query(
              'SELECT environment, endpoint, token, sol_user AS "solUser", sol_password AS "solPass" FROM sunat_config WHERE company_id = $1 ORDER BY id DESC LIMIT 1',
              [companyId]
            );
          } else {
            throw e;
          }
        }
        return q.rows[0] || { environment: 'Prueba', endpoint: '', token: '', solUser: '', solPass: '' };
      });
      res.json(out);
    })
  );

  r.put(
    '/config/sunat',
    asyncHandler(async (req, res) => {
      const companyRuc = req.body?.companyRuc == null ? '' : String(req.body.companyRuc);
      const environment = String(req.body?.environment || 'Prueba').trim();
      const endpoint = String(req.body?.endpoint || '').trim();
      const token = String(req.body?.token || '');

      const solUserIn = req.body?.solUser == null ? null : String(req.body.solUser);
      const solPassIn = req.body?.solPass == null ? null : String(req.body.solPass);

      // Normalize credentials: accept either explicit fields or token in format USUARIO|CLAVE.
      let solUser = solUserIn == null ? '' : String(solUserIn).trim();
      let solPass = solPassIn == null ? '' : String(solPassIn).trim();

      if ((!solUserIn && !solPassIn) && token.includes('|')) {
        const i = token.indexOf('|');
        solUser = token.slice(0, i).trim();
        solPass = token.slice(i + 1).trim();
      }

      // Validate: don't allow half-complete SOL creds.
      if ((solUser && !solPass) || (!solUser && solPass)) throw badRequest('Completa usuario y clave SOL.');

      // Persist token for backwards-compatibility (used by older UI). Keep it aligned.
      const tokenOut = solUser && solPass ? `${solUser}|${solPass}` : String(token || '');

      await withClient(async (client) => {
        const companyId = await getCompanyId(client, companyRuc);

        // Backward-compatible: ensure SOL columns exist.
        try {
          await client.query("ALTER TABLE sunat_config ADD COLUMN IF NOT EXISTS sol_user TEXT NOT NULL DEFAULT ''");
          await client.query("ALTER TABLE sunat_config ADD COLUMN IF NOT EXISTS sol_password TEXT NOT NULL DEFAULT ''");
        } catch {
          // ignore
        }

        // Replace previous config (1 row per company). Requires UNIQUE(company_id).
        await client.query(
          `INSERT INTO sunat_config(company_id, environment, endpoint, token, sol_user, sol_password)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (company_id) DO UPDATE
           SET environment = EXCLUDED.environment,
               endpoint = EXCLUDED.endpoint,
               token = EXCLUDED.token,
               sol_user = EXCLUDED.sol_user,
               sol_password = EXCLUDED.sol_password,
               updated_at = NOW()`,
          [companyId, environment, endpoint, tokenOut, solUser, solPass]
        );
      });
      res.json({ ok: true });
    })
  );

  return r;
}

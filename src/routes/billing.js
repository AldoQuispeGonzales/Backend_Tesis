import { Router } from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { asyncHandler } from '../middleware/asyncHandler.js';
import { badRequest, notFound } from '../util/httpError.js';
import { withClient } from '../db/pool.js';
import { getCompanyId } from '../db/company.js';
import { createBillingArtifacts } from '../util/billingArtifacts.js';
import { unzipSingleFile } from '../util/unzipSingleFile.js';
import { loadPfxAsPem } from '../util/pfxToPem.js';
import { buildUblCreditNoteXml, buildUblInvoiceXml } from '../util/sunatUbl.js';
import { signUblXml } from '../util/signUblXml.js';
import { zipSingleFile } from '../util/zipSingleFile.js';

function typeToSunatCode(type) {
  const t = String(type || '').toLowerCase();
  if (t.includes('factura')) return '01';
  if (t.includes('boleta')) return '03';
  if (t.includes('credito') || t.includes('crédito') || t.includes('nota de crédito')) return '07';
  return '00';
}

function decodeXmlText(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .trim();
}

function extractFirstTag(xml, tagName) {
  const m = String(xml || '').match(new RegExp(`<((?:\\w+:)?)${tagName}[^>]*>([\\s\\S]*?)<\\/\\1${tagName}>`, 'i'));
  return m ? decodeXmlText(m[2]) : '';
}

function extractAllTags(xml, tagName) {
  const re = new RegExp(`<((?:\\w+:)?)${tagName}[^>]*>([\\s\\S]*?)<\\/\\1${tagName}>`, 'gi');
  const out = [];
  let m;
  // eslint-disable-next-line no-cond-assign
  while ((m = re.exec(String(xml || '')))) out.push(decodeXmlText(m[2]));
  return out;
}

function parseCdrFromSunatXml(cdrXml, expected) {
  const xml = String(cdrXml || '');
  const expectedRuc = String(expected?.ruc || '').trim();
  const expectedDoc = String(expected?.docCode || '').trim();

  // Prefer the response inside DocumentResponse for the matching document.
  const docResponses = xml.match(/<(?:\w+:)?DocumentResponse\b[\s\S]*?<\/(?:\w+:)?DocumentResponse>/gi) || [];
  let picked = docResponses[0] || xml;
  if (expectedDoc) {
    const match = docResponses.find((block) => new RegExp(`<((?:\\w+:)?)ReferenceID[^>]*>\s*${expectedDoc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\s*<\\/\\1ReferenceID>`, 'i').test(block));
    if (match) picked = match;
  }

  const referenceId = extractFirstTag(picked, 'ReferenceID') || extractFirstTag(xml, 'ReferenceID');
  const responseCode = extractFirstTag(picked, 'ResponseCode') || extractFirstTag(xml, 'ResponseCode');
  const description = extractFirstTag(picked, 'Description') || extractFirstTag(xml, 'Description');
  const notes = extractAllTags(xml, 'Note');

  // ReceiverParty cbc:ID holds the receiver RUC.
  const receiverIdRaw = extractFirstTag(xml, 'ReceiverParty') ? extractFirstTag(xml, 'ID') : '';
  // The above is too naive; try a direct regex in the ReceiverParty block.
  const receiverBlock = (xml.match(/<(?:\w+:)?ReceiverParty\b[\s\S]*?<\/(?:\w+:)?ReceiverParty>/i) || [])[0] || '';
  const receiverId = extractFirstTag(receiverBlock, 'ID') || receiverIdRaw;
  const receiverRuc = String(receiverId || '').trim().replace(/^\D+/, '').replace(/\D+$/,'');

  // Validate CDR belongs to the expected document/company.
  const validationIssues = [];
  if (expectedDoc && referenceId && referenceId !== expectedDoc) validationIssues.push(`CDR ReferenceID=${referenceId} no coincide con documento=${expectedDoc}`);
  if (expectedRuc && receiverRuc && receiverRuc !== expectedRuc) validationIssues.push(`CDR ReceiverParty=${receiverRuc} no coincide con RUC empresa=${expectedRuc}`);

  // Detect SUNAT error code embedded in notes (e.g. "4093 - ...").
  const noteCode = (() => {
    for (const n of notes) {
      const m = String(n).match(/^(\d{4})\s*-/);
      if (m) return Number(m[1]);
    }
    return null;
  })();

  let accepted = responseCode === '0';
  let msg = description || (accepted ? 'CDR recibido y aceptado' : responseCode ? `SUNAT respondió código ${responseCode}` : 'CDR recibido');

  if (notes.length) msg = `${msg} | ${notes[0]}`;

  // If SUNAT sent an error note code, treat as rejection even if ResponseCode is 0.
  if (noteCode != null && noteCode >= 2000) accepted = false;

  if (validationIssues.length) {
    accepted = false;
    msg = `CDR no corresponde: ${validationIssues.join(' | ')}`;
  }

  return {
    accepted,
    responseCode: String(responseCode || '').trim(),
    referenceId,
    receiverRuc,
    notes,
    message: msg
  };
}

function parseSoapTag(xml, tag) {
  // Match with or without namespace prefix.
  const re = new RegExp(`<((?:\\w+:)?)${tag}[^>]*>([\\s\\S]*?)<\\/\\1${tag}>`, 'i');
  const m = String(xml || '').match(re);
  return m ? String(m[2]).trim() : '';
}

function buildSunatSoapEnvelope({ username, password, fileName, contentBase64 }) {
  const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  return `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ser="http://service.sunat.gob.pe" xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">
  <soapenv:Header>
    <wsse:Security soapenv:mustUnderstand="1">
      <wsse:UsernameToken>
        <wsse:Username>${esc(username)}</wsse:Username>
         <wsse:Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordText">${esc(
           password
         )}</wsse:Password>
      </wsse:UsernameToken>
    </wsse:Security>
  </soapenv:Header>
  <soapenv:Body>
    <ser:sendBill>
      <fileName>${esc(fileName)}</fileName>
      <contentFile>${esc(contentBase64)}</contentFile>
    </ser:sendBill>
  </soapenv:Body>
</soapenv:Envelope>`;
}

async function sendZipToSunatAndGetCdr({ endpoint, username, password, fileName, zipBytes }) {
  const envelope = buildSunatSoapEnvelope({
    username,
    password,
    fileName,
    contentBase64: Buffer.from(zipBytes).toString('base64')
  });

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/xml; charset=utf-8',
      SOAPAction: 'sendBill'
    },
    body: envelope
  });

  const text = await resp.text();
  const fault = parseSoapTag(text, 'faultstring') || parseSoapTag(text, 'faultcode');
  const appResp = parseSoapTag(text, 'applicationResponse');

  // eslint-disable-next-line no-console
  console.log('[SUNAT] soap result', {
    http: resp.status,
    ok: resp.ok,
    fault: fault ? String(fault).slice(0, 250) : ''
  });

  if (!resp.ok || fault) {
    const msg = fault || `SUNAT respondió HTTP ${resp.status}`;
    const err = new Error(msg);
    err.status = 400;
    throw err;
  }

  if (!appResp) {
    const err = new Error('SUNAT no devolvió CDR (applicationResponse vacío)');
    err.status = 400;
    throw err;
  }

  const zipCdr = Buffer.from(String(appResp).trim(), 'base64');
  const { fileName: cdrFileName, fileBytes, uncompressedSize } = unzipSingleFile(zipCdr);
  const cdrXml = fileBytes.toString('utf8');

  // eslint-disable-next-line no-console
  console.log('[SUNAT] CDR zip', { fileName: cdrFileName, uncompressedSize, zipBytes: zipCdr.length });

  return { cdrXml };
}

function parseSunatToken(token) {
  const raw = String(token || '').trim();
  if (!raw) return null;
  const parts = raw.includes('|') ? raw.split('|') : raw.split(':');
  if (parts.length < 2) return null;
  const username = String(parts[0] || '').trim();
  const password = String(parts.slice(1).join(raw.includes('|') ? '|' : ':') || '').trim();
  if (!username || !password) return null;
  return { username, password };
}

async function updateBillingStatusAndCdr(client, id, sunatStatus, responseMsg, channel = null, cdrXmlOverride = null) {
  await client.query(
    `UPDATE billing_documents
     SET sunat_status = $1::sunat_status,
         response = $2,
         channel = COALESCE($3::sunat_channel, channel)
     WHERE id = $4`,
    [sunatStatus, responseMsg, channel, id]
  );

  // Sync the CDR file on disk.
  try {
    const q2 = await client.query(
      `SELECT series, correlative, cdr_path AS "cdrPath", sunat_status AS "sunatStatus", response
       FROM billing_documents WHERE id = $1`,
      [id]
    );
    const row = q2.rows[0];
       if (row?.cdrPath) {
         const code2 = `${row.series}-${String(row.correlative).padStart(4, '0')}`;
         const xml2 = cdrXmlOverride || buildCdrXml({ code: code2, sunatStatus: row.sunatStatus, response: row.response });
         const dir2 = path.dirname(String(row.cdrPath));
         await fs.mkdir(dir2, { recursive: true });
         await fs.writeFile(String(row.cdrPath), xml2, 'utf8');
       }
  } catch {
    // ignore
  }
}

function buildCdrXml({ code, sunatStatus, response }) {
  const status = String(sunatStatus || '').toUpperCase();
  const estado = status === 'ACEPTADO' ? 'ACEPTADO' : status === 'RECHAZADO' ? 'RECHAZADO' : 'PENDIENTE';
  const msg = String(response || '').trim() || (estado === 'ACEPTADO' ? 'CDR recibido y aceptado' : 'Pendiente de envio a SUNAT');

  const safe = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<?xml version="1.0" encoding="UTF-8"?>
<CDR>
  <Documento>${safe(code)}</Documento>
  <Estado>${safe(estado)}</Estado>
  <Mensaje>${safe(msg)}</Mensaje>
</CDR>
`;
}

function toMoney(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.round(v * 100) / 100;
}

function defaultSunatSystemDir() {
  return String(process.env.SUNAT_SYSTEM_DIR || 'C:\\Sunat - Sistema');
}

function isPathUnderBase(p, baseDir) {
  const base = path.resolve(String(baseDir || ''));
  const target = path.resolve(String(p || ''));
  if (!base || base === '.' || !target || target === '.') return false;
  const baseNorm = base.endsWith(path.sep) ? base : base + path.sep;
  return target.toLowerCase().startsWith(baseNorm.toLowerCase());
}

async function openExplorerSelect(filePath) {
  const p = String(filePath || '').trim();
  if (!p) throw new Error('Ruta vacía');

  const target = path.resolve(p);

  const spawnExplorer = (args) => {
    // Detach so the API request doesn't depend on Explorer's exit code.
    const child = spawn('explorer.exe', args, { detached: true, stdio: 'ignore', windowsHide: false });
    child.unref();
  };

  // If the file is missing, fall back to opening the directory.
  let fileExists = false;
  try {
    await fs.access(target);
    fileExists = true;
  } catch {
    fileExists = false;
  }

  if (fileExists) {
    // Most reliable form on Windows: explorer.exe /select, <fullpath>
    spawnExplorer(['/select,', target]);
    return;
  }

  // If the file doesn't exist, open the nearest existing directory.
  let dir = path.dirname(target);
  let opened = false;
  while (dir && dir !== path.dirname(dir)) {
    try {
      await fs.access(dir);
      spawnExplorer([dir]);
      opened = true;
      break;
    } catch {
      dir = path.dirname(dir);
    }
  }

  if (!opened) {
    // Fall back to the system folder base.
    spawnExplorer([defaultSunatSystemDir()]);
  }
}

async function buildAndPersistSunatZipForDoc(client, companyId, docId) {
  const d = await client.query(
    `SELECT id, type, series, correlative,
            client_document AS "clientDocument",
            client_name AS "clientName",
            detail, subtotal, igv, total,
            xml_path AS "xmlPath", zip_path AS "zipPath",
            affected_doc_type AS "affectedDocType",
            affected_doc_id AS "affectedDocId",
            credit_note_reason_code AS "creditNoteReasonCode",
            credit_note_reason AS "creditNoteReason"
     FROM billing_documents
     WHERE id = $1`,
    [docId]
  );
  const doc = d.rows[0];
  if (!doc?.id) throw new Error('Documento no encontrado');

  if (!doc.series || !doc.correlative) throw new Error('Documento sin serie/correlativo. Configura Series y vuelve a emitir.');

  const company = await client.query(
    'SELECT ruc, name, address, ubigeo, distrito, provincia, departamento FROM company WHERE id = $1',
    [companyId]
  );
  const ruc = String(company.rows[0]?.ruc || '').trim();
  if (!ruc) throw new Error('Empresa sin RUC configurado. Revisa Configuración -> Empresa.');

  const supplierName = String(company.rows[0]?.name || '').trim();
  const ubigeo = String(company.rows[0]?.ubigeo || '').trim();
  if (!/^\d{6}$/.test(ubigeo)) {
    throw new Error('Configura ubigeo de la empresa (6 dígitos) en Configuración -> Empresa.');
  }

  const cert = await client.query(
    'SELECT path, password FROM certificate_config WHERE company_id = $1 ORDER BY id DESC LIMIT 1',
    [companyId]
  );
  const certPath = String(cert.rows[0]?.path || '').trim();
  const certPassword = String(cert.rows[0]?.password || '');
  if (!certPath) throw new Error('No hay certificado configurado. Sube el .pfx en Configuración -> Certificado.');
  if (!certPassword) throw new Error('No hay contraseña del certificado en BD. Vuelve a subir el .pfx con contraseña.');

  const typeCode = typeToSunatCode(doc.type);
  if (typeCode !== '01' && typeCode !== '03' && typeCode !== '07') {
    throw new Error(`Tipo ${String(doc.type)} aún no implementado para UBL real.`);
  }

  const code = `${doc.series}-${String(doc.correlative).padStart(4, '0')}`;
  const base = `${ruc}-${typeCode}-${code}`;
  const signatureId = `SIG-${base}`;

  const issueDate = new Date().toISOString().slice(0, 10);

  const common = {
    ruc,
    supplierName,
    supplierUbigeo: ubigeo,
    supplierAddress: String(company.rows[0]?.address || ''),
    customerDoc: String(doc.clientDocument || ''),
    customerName: String(doc.clientName || ''),
    issueDate,
    id: code,
    signatureId,
    lineDescription: String(doc.detail || ''),
    subtotal: Number(doc.subtotal),
    igv: Number(doc.igv),
    total: Number(doc.total)
  };

  const mapAffectedType = (v) => {
    const raw = String(v || '').trim();
    if (raw === '01' || raw === '03') return raw;
    if (raw.toLowerCase().includes('factura')) return '01';
    if (raw.toLowerCase().includes('boleta')) return '03';
    return '';
  };

  let unsigned;
  if (typeCode === '07') {
    const affectedDocTypeCode = mapAffectedType(doc.affectedDocType);
    const affectedDocId = String(doc.affectedDocId || '').trim();
    const reasonCode = String(doc.creditNoteReasonCode || '').trim();
    const reason = String(doc.creditNoteReason || '').trim();
    if (!affectedDocTypeCode || !affectedDocId || !reasonCode || !reason) {
      throw new Error('Nota de crédito incompleta: configura documento afectado y motivo.');
    }
    unsigned = buildUblCreditNoteXml({
      ...common,
      affectedDocTypeCode,
      affectedDocId,
      discrepancyCode: reasonCode,
      discrepancyDescription: reason
    });
  } else {
    unsigned = buildUblInvoiceXml({
      ...common,
      invoiceTypeCode: typeCode
    });
  }

  const { privateKeyPem, certDerBase64 } = await loadPfxAsPem(certPath, certPassword);
  const signed = signUblXml({ xml: unsigned, privateKeyPem, certDerBase64, signatureId });

  const baseDir = path.dirname(String(doc.xmlPath || '').trim() || String(doc.zipPath || '').trim());
  if (!baseDir || baseDir === '.') throw new Error('No se encontró carpeta de salida para el documento.');
  await fs.mkdir(baseDir, { recursive: true });

  const xmlName = `${base}.xml`;
  const zipName = `${base}.zip`;
  const xmlPath = path.join(baseDir, xmlName);
  const zipPath = path.join(baseDir, zipName);

  await fs.writeFile(xmlPath, signed, 'utf8');
  const zipBytes = zipSingleFile(xmlName, Buffer.from(signed, 'utf8'));
  await fs.writeFile(zipPath, zipBytes);

  await client.query('UPDATE billing_documents SET xml_path = $1, zip_path = $2 WHERE id = $3', [xmlPath, zipPath, docId]);

  return { ruc, typeCode, code, base, xmlPath, zipPath, zipBytes };
}

async function getCompanyForUbl(client, companyId) {
  // Backward-compatible: ensure ubigeo exists.
  try {
    return await client.query(
      'SELECT ruc, name, address, ubigeo, distrito, provincia, departamento FROM company WHERE id = $1',
      [companyId]
    );
  } catch (e) {
    if (e?.code === '42703') {
      await client.query("ALTER TABLE company ADD COLUMN IF NOT EXISTS ubigeo TEXT NOT NULL DEFAULT ''");
      return await client.query(
        'SELECT ruc, name, address, ubigeo, distrito, provincia, departamento FROM company WHERE id = $1',
        [companyId]
      );
    }
    throw e;
  }
}

async function validateSunatPreflight(client, companyId, type, shouldSendSunat) {
  const issues = [];

  const companyQ = await getCompanyForUbl(client, companyId);
  const ruc = String(companyQ.rows[0]?.ruc || '').trim();
  const ubigeo = String(companyQ.rows[0]?.ubigeo || '').trim();
  if (!/^\d{11}$/.test(ruc)) issues.push('Empresa: RUC inválido');
  if (!/^\d{6}$/.test(ubigeo)) issues.push('Empresa: ubigeo inválido (6 dígitos, ej: 150101)');

  const cert = await client.query(
    'SELECT path, password FROM certificate_config WHERE company_id = $1 ORDER BY id DESC LIMIT 1',
    [companyId]
  );
  const certPath = String(cert.rows[0]?.path || '').trim();
  const certPassword = String(cert.rows[0]?.password || '');
  if (!certPath) issues.push('Certificado: falta path (.pfx)');
  if (!certPassword) issues.push('Certificado: falta password (vuelve a subir el .pfx con password)');

  if (shouldSendSunat) {
    // Ensure SUNAT config exists and has creds.
    let cfg;
    try {
      cfg = await client.query(
        'SELECT endpoint, sol_user AS "solUser", sol_password AS "solPass", token FROM sunat_config WHERE company_id = $1 ORDER BY id DESC LIMIT 1',
        [companyId]
      );
    } catch (e) {
      if (e?.code === '42703') {
        await client.query("ALTER TABLE sunat_config ADD COLUMN IF NOT EXISTS sol_user TEXT NOT NULL DEFAULT ''");
        await client.query("ALTER TABLE sunat_config ADD COLUMN IF NOT EXISTS sol_password TEXT NOT NULL DEFAULT ''");
        cfg = await client.query(
          'SELECT endpoint, sol_user AS "solUser", sol_password AS "solPass", token FROM sunat_config WHERE company_id = $1 ORDER BY id DESC LIMIT 1',
          [companyId]
        );
      } else {
        throw e;
      }
    }

    const endpoint = String(cfg.rows[0]?.endpoint || '').trim();
    const solUser = String(cfg.rows[0]?.solUser || '').trim();
    const solPass = String(cfg.rows[0]?.solPass || '').trim();
    const token = String(cfg.rows[0]?.token || '');
    const hasCreds = (solUser && solPass) || (token.includes('|') && token.indexOf('|') > 0);
    if (!endpoint) issues.push('SUNAT: falta endpoint');
    if (!hasCreds) issues.push('SUNAT: faltan credenciales SOL (usuario/clave)');
  }

  if (issues.length) {
    // eslint-disable-next-line no-console
    console.error('[SUNAT] preflight validation failed', { type, issues });
    throw badRequest(`Valida configuración antes de emitir:\n- ${issues.join('\n- ')}`, 'SUNAT_PREFLIGHT_FAILED');
  }
}

export function billingRouter() {
  const r = Router();

  async function ensureDocumentSeriesFns(client) {
    await client.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
    await client.query(`
      CREATE TABLE IF NOT EXISTS system_secrets (
        name TEXT PRIMARY KEY,
        secret_hash TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(
      "INSERT INTO system_secrets(name, secret_hash) VALUES ('series_admin_password', crypt('AluQen+', gen_salt('bf', 10))) ON CONFLICT (name) DO UPDATE SET secret_hash = EXCLUDED.secret_hash"
    );
    await client.query(`
      CREATE OR REPLACE FUNCTION check_series_admin_password(p_password TEXT)
      RETURNS BOOLEAN AS $$
      DECLARE h TEXT;
      BEGIN
        SELECT secret_hash INTO h FROM system_secrets WHERE name='series_admin_password';
        IF h IS NULL THEN RETURN FALSE; END IF;
        RETURN crypt(COALESCE(p_password,''), h) = h;
      END;
      $$ LANGUAGE plpgsql;
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS document_series (
        company_id BIGINT NOT NULL REFERENCES company(id) ON DELETE CASCADE,
        doc_type billing_doc_type NOT NULL,
        scope TEXT NOT NULL DEFAULT '',
        series TEXT NOT NULL,
        next_correlative INTEGER NOT NULL DEFAULT 1,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (company_id, doc_type, scope)
      )
    `);
    await client.query("ALTER TABLE document_series ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT ''");

    // Expand PK if the table existed with the old PK.
    try {
      const pk = await client.query(
        `SELECT c.conname,
                array_agg(a.attname ORDER BY k.ord) AS cols
         FROM pg_constraint c
         JOIN unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord) ON TRUE
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
         WHERE c.contype = 'p'
           AND c.conrelid = 'document_series'::regclass
         GROUP BY c.conname`
      );
      const cols = pk.rows[0]?.cols || [];
      const conname = pk.rows[0]?.conname;
      if (conname && Array.isArray(cols) && cols.length === 2 && cols[0] === 'company_id' && cols[1] === 'doc_type') {
        await client.query(`ALTER TABLE document_series DROP CONSTRAINT ${conname}`);
        await client.query('ALTER TABLE document_series ADD CONSTRAINT document_series_pkey PRIMARY KEY (company_id, doc_type, scope)');
      }
    } catch {
      // ignore
    }

    await client.query(`
      CREATE OR REPLACE FUNCTION set_document_series_scoped(
        p_company_id BIGINT,
        p_doc_type billing_doc_type,
        p_scope TEXT,
        p_series TEXT,
        p_next_correlative INTEGER DEFAULT 1,
        p_password TEXT DEFAULT NULL
      )
      RETURNS VOID AS $$
      BEGIN
        IF p_next_correlative IS NULL OR p_next_correlative < 1 THEN
          RAISE EXCEPTION 'next_correlative debe ser >= 1';
        END IF;
        IF p_series IS NULL OR btrim(p_series) = '' THEN
          RAISE EXCEPTION 'series es obligatoria';
        END IF;

        IF EXISTS (
          SELECT 1 FROM document_series ds
          WHERE ds.company_id=p_company_id AND ds.doc_type=p_doc_type AND ds.scope=COALESCE(p_scope,'')
        ) THEN
          IF p_password IS NULL OR NOT check_series_admin_password(p_password) THEN
            RAISE EXCEPTION 'PASSWORD_REQUIRED' USING ERRCODE='28000', DETAIL='Esta serie ya fue configurada. Para cambiarla se requiere password.';
          END IF;
          UPDATE document_series
          SET series=btrim(p_series), next_correlative=p_next_correlative, updated_at=NOW()
          WHERE company_id=p_company_id AND doc_type=p_doc_type AND scope=COALESCE(p_scope,'');
        ELSE
          INSERT INTO document_series(company_id, doc_type, scope, series, next_correlative)
          VALUES (p_company_id, p_doc_type, COALESCE(p_scope,''), btrim(p_series), p_next_correlative);
        END IF;
      END;
      $$ LANGUAGE plpgsql;
    `);

    await client.query(`
      CREATE OR REPLACE FUNCTION allocate_document_number_scoped(
        p_company_id BIGINT,
        p_doc_type billing_doc_type,
        p_scope TEXT
      )
      RETURNS TABLE(series TEXT, correlative INTEGER) AS $$
      DECLARE v_series TEXT; v_corr INTEGER;
      BEGIN
        SELECT ds.series, ds.next_correlative INTO v_series, v_corr
        FROM document_series ds
        WHERE ds.company_id=p_company_id AND ds.doc_type=p_doc_type AND ds.scope=COALESCE(p_scope,'')
        FOR UPDATE;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'SERIES_NOT_CONFIGURED' USING ERRCODE='22023', DETAIL='Configura la serie del comprobante antes de emitir.';
        END IF;

        -- If the configured correlativo was set behind existing documents, skip used numbers.
        WHILE EXISTS (
          SELECT 1
          FROM billing_documents bd
          WHERE bd.type = p_doc_type
            AND bd.series = v_series
            AND bd.correlative = v_corr
        ) LOOP
          v_corr := v_corr + 1;
        END LOOP;

        UPDATE document_series SET next_correlative=v_corr+1, updated_at=NOW()
        WHERE company_id=p_company_id AND doc_type=p_doc_type AND scope=COALESCE(p_scope,'');
        RETURN QUERY SELECT v_series, v_corr;
      END;
      $$ LANGUAGE plpgsql;
    `);

    await client.query(`
      CREATE OR REPLACE FUNCTION set_document_series(
        p_company_id BIGINT,
        p_doc_type billing_doc_type,
        p_series TEXT,
        p_next_correlative INTEGER DEFAULT 1,
        p_password TEXT DEFAULT NULL
      )
      RETURNS VOID AS $$
      BEGIN
        PERFORM set_document_series_scoped(p_company_id, p_doc_type, '', p_series, p_next_correlative, p_password);
      END;
      $$ LANGUAGE plpgsql;
    `);

    await client.query(`
      CREATE OR REPLACE FUNCTION allocate_document_number(
        p_company_id BIGINT,
        p_doc_type billing_doc_type
      )
      RETURNS TABLE(series TEXT, correlative INTEGER) AS $$
      BEGIN
        RETURN QUERY SELECT * FROM allocate_document_number_scoped(p_company_id, p_doc_type, '');
      END;
      $$ LANGUAGE plpgsql;
    `);
  }

  r.get(
    '/billing-documents',
    asyncHandler(async (_req, res) => {
      const out = await withClient(async (client) => {
        const q = await client.query(
          `SELECT
             id,
             type,
             client_id AS "clientId",
             order_id AS "orderId",
             client_document AS "clientDocument",
             client_name AS "clientName",
             detail,
             subtotal,
             igv,
             total,
             series,
             correlative,
             xml_path AS "xmlPath",
             zip_path AS "zipPath",
             pdf_path AS "pdfPath",
             cdr_path AS "cdrPath",
             certificate_path AS "certificatePath",
             channel,
             sunat_status AS "sunatStatus",
             response,
             created_at AS "createdAt"
           FROM billing_documents
           ORDER BY id DESC`
        );
        return q.rows;
      });
      res.json(out);
    })
  );

  r.get(
    '/billing-documents/:id/pdf',
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) throw badRequest('id inválido');

      const out = await withClient(async (client) => {
        const q = await client.query(
          'SELECT pdf_path AS "pdfPath", zip_path AS "zipPath" FROM billing_documents WHERE id = $1',
          [id]
        );
        return q.rows[0] || null;
      });
      if (!out) throw notFound('Documento no encontrado');

      const pdfPath = String(out.pdfPath || '').trim();
      if (!pdfPath) throw notFound('PDF no disponible');

      const base = defaultSunatSystemDir();
      if (!isPathUnderBase(pdfPath, base)) throw badRequest('Ruta PDF no permitida');

      let bytes;
      try {
        bytes = await fs.readFile(pdfPath);
      } catch {
        throw notFound('PDF no encontrado en disco');
      }

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="${path.basename(pdfPath)}"`);
      res.send(bytes);
    })
  );

  r.post(
    '/billing-documents/:id/open-folder',
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) throw badRequest('id inválido');

      const out = await withClient(async (client) => {
        const q = await client.query(
          'SELECT pdf_path AS "pdfPath", xml_path AS "xmlPath", zip_path AS "zipPath", cdr_path AS "cdrPath" FROM billing_documents WHERE id = $1',
          [id]
        );
        return q.rows[0] || null;
      });
      if (!out) throw notFound('Documento no encontrado');

      const pdfPath = String(out.pdfPath || '').trim();
      const anyPath = pdfPath || String(out.xmlPath || '').trim() || String(out.zipPath || '').trim() || String(out.cdrPath || '').trim();
      if (!anyPath) throw badRequest('No hay rutas de archivo para este documento');

      const base = defaultSunatSystemDir();
      if (!isPathUnderBase(anyPath, base)) throw badRequest('Ruta no permitida');

      try {
        await openExplorerSelect(anyPath);
      } catch (e) {
        const msg = String(e?.message || e || '').trim();
        throw badRequest(`No se pudo abrir el explorador: ${msg}`);
      }

      res.json({ ok: true, path: anyPath });
    })
  );

  r.post(
    '/billing-documents',
    asyncHandler(async (req, res) => {
      const b = req.body || {};
      const type = String(b.type || '').trim();
      const clientId = b.clientId == null ? null : Number(b.clientId);
      const orderId = b.orderId == null ? null : Number(b.orderId);
      const clientDocument = String(b.clientDocument || '').trim();
      const clientName = String(b.clientName || '').trim();
      const detail = String(b.detail || '').trim();
      const subtotalIn = toMoney(b.subtotal);
      const channel = String(b.channel || 'API directa SUNAT').trim();
      const certificatePath = String(b.certificatePath || '/certificados/firma.pfx').trim();
      const companyRuc = b.companyRuc == null ? '' : String(b.companyRuc);
       const validateSunat = Boolean(b.validateSunat);

      const affectedDocType = b.affectedDocType == null ? '' : String(b.affectedDocType).trim();
      const affectedDocId = b.affectedDocId == null ? '' : String(b.affectedDocId).trim();
      const creditNoteReasonCode = b.creditNoteReasonCode == null ? '' : String(b.creditNoteReasonCode).trim();
      const creditNoteReason = b.creditNoteReason == null ? '' : String(b.creditNoteReason).trim();

      if (!type) throw badRequest('type es requerido');
      // For Boleta, DNI/Nombre becomes conditionally required based on total (rule validated after totals calculation).
      if (type !== 'Boleta' && (!clientDocument || !clientName)) throw badRequest('clientDocument y clientName son requeridos');
      if (!detail) throw badRequest('detail es requerido');
      if (!Number.isFinite(subtotalIn) || subtotalIn < 0) throw badRequest('subtotal inválido');

      if (type === 'Nota de crédito') {
        if (!affectedDocType || !affectedDocId || !creditNoteReasonCode || !creditNoteReason) {
          throw badRequest('Para Nota de crédito: completa documento afectado y motivo.', 'CREDIT_NOTE_MISSING_FIELDS');
        }
      }

      const created = await withClient(async (client) => {
          await client.query('BEGIN');
          try {
            const companyId = await getCompanyId(client, companyRuc);

            // Decide if this document must be valid for SUNAT.
            const shouldSendSunat = type !== 'Nota de venta' || validateSunat;
            if (shouldSendSunat) await validateSunatPreflight(client, companyId, type, true);

            const company = await getCompanyForUbl(client, companyId);
            const companyRow = company.rows[0] || {};
            const ruc = String(companyRow?.ruc || '').trim();

            // Load order data for PDF (optional).
            let orderRow = null;
            if (orderId && Number.isFinite(orderId)) {
              try {
                const oq = await client.query(
                  `SELECT id,
                          zone,
                          delivery_address AS "deliveryAddress",
                          service_type AS "serviceType",
                          quantity_m3 AS "quantityM3",
                          unit_price AS "unitPrice",
                          delivery_date AS "deliveryDate"
                   FROM orders
                   WHERE id = $1`,
                  [orderId]
                );
                orderRow = oq.rows[0] || null;
              } catch {
                orderRow = null;
              }
            }

            // Load client address (optional).
            let clientAddress = '';
            if (clientId && Number.isFinite(clientId)) {
              try {
                const cq = await client.query('SELECT address FROM clients WHERE id = $1', [clientId]);
                clientAddress = String(cq.rows[0]?.address || '');
              } catch {
                clientAddress = '';
              }
            }

           const tax = await client.query(
            `SELECT igv_rate
             FROM tax_config
             WHERE company_id = $1
             ORDER BY effective_from DESC, id DESC
             LIMIT 1`,
            [companyId]
          );
          const igvRate = Number(tax.rows[0]?.igv_rate ?? 18);
          const igv = toMoney((subtotalIn * igvRate) / 100);
          const total = toMoney(subtotalIn + igv);

          // Boleta rule: DNI required when Total >= 700.
          let finalClientDocument = clientDocument;
          let finalClientName = clientName;
          if (type === 'Boleta') {
            const doc = String(finalClientDocument || '').trim();
            const name = String(finalClientName || '').trim();

            if (total >= 700) {
              if (!/^\d{8}$/.test(doc)) {
                throw badRequest(
                  'Boleta: si el Total es S/ 700 o más, es obligatorio identificar al cliente con DNI (8 dígitos).',
                  'BOLETA_DNI_REQUIRED'
                );
              }
              if (!name) {
                throw badRequest('Boleta: si el Total es S/ 700 o más, el nombre del cliente es obligatorio.', 'BOLETA_NAME_REQUIRED');
              }
            } else {
              // Total < 700: allow not identifying the client.
              if (!doc) finalClientDocument = '0';
              if (!name) finalClientName = 'CLIENTE VARIOS';
            }
          }

            let alloc;
            try {
              if (type === 'Nota de crédito') {
                const scope = String(affectedDocType || '').toLowerCase().includes('boleta') ? 'Boleta' : 'Factura';
                alloc = await client.query('SELECT * FROM allocate_document_number_scoped($1, $2::billing_doc_type, $3)', [
                  companyId,
                  type,
                  scope
                ]);
              } else {
                alloc = await client.query('SELECT * FROM allocate_document_number($1, $2::billing_doc_type)', [companyId, type]);
              }
            } catch (e) {
              const msg = String((e && (e.message || e.detail)) || '');
              if (e?.code === '42883' && (msg.includes('allocate_document_number') || msg.includes('allocate_document_number_scoped'))) {
                await ensureDocumentSeriesFns(client);
                if (type === 'Nota de crédito') {
                  const scope = String(affectedDocType || '').toLowerCase().includes('boleta') ? 'Boleta' : 'Factura';
                  alloc = await client.query('SELECT * FROM allocate_document_number_scoped($1, $2::billing_doc_type, $3)', [
                    companyId,
                    type,
                    scope
                  ]);
                } else {
                  alloc = await client.query('SELECT * FROM allocate_document_number($1, $2::billing_doc_type)', [companyId, type]);
                }
              } else if (String(msg).includes('SERIES_NOT_CONFIGURED')) {
                throw badRequest('Configura la serie del comprobante (Configuración -> Series) antes de emitir.', 'SERIES_NOT_CONFIGURED');
              } else {
                throw e;
              }
            }

            const series = alloc.rows[0]?.series;
            const correlative = alloc.rows[0]?.correlative;
            if (!series || !correlative) throw badRequest('Configura la serie del comprobante (Configuración -> Series) antes de emitir.', 'SERIES_NOT_CONFIGURED');

            const code = `${series}-${String(correlative).padStart(4, '0')}`;

            const typeCode = typeToSunatCode(type);

            // SUNAT rule (practical): Nota de crédito series must start with F (affects factura) or B (affects boleta).
            if (typeCode === '07') {
              const expectedPrefix = String(affectedDocType || '').toLowerCase().includes('boleta') ? 'B' : 'F';
              const s = String(series).trim().toUpperCase();
              if (!/^[A-Z0-9]{1,10}$/.test(s) || !s.startsWith(expectedPrefix)) {
                const example = expectedPrefix === 'F' ? 'FC01' : 'BC01';
                throw badRequest(
                  `Serie de Nota de crédito inválida: "${series}". Debe iniciar con "${expectedPrefix}" (ej: ${example}) según el documento afectado. Corrige en Configuración -> Series (Nota de crédito).`,
                  'CREDIT_NOTE_BAD_SERIES'
                );
              }
            }
            const sunatBase = shouldSendSunat && ruc && typeCode !== '00' ? `${ruc}-${typeCode}-${code}` : code;

            // Preflight UBL signing before writing files, so we fail fast.
            let signedXml = null;
            let signedZipBytes = null;
            let sunatCdrXml = null;
            let sunatResponseMsg = '';
            let finalSunatStatus = 'Borrador';
             if (shouldSendSunat) {
               const ubigeo = String(companyRow.ubigeo || '').trim();
               const supplierName = String(companyRow.name || '').trim();
               const signatureId = `SIG-${sunatBase}`;

              const cert = await client.query(
                'SELECT path, password FROM certificate_config WHERE company_id = $1 ORDER BY id DESC LIMIT 1',
                [companyId]
              );
              const certPath = String(cert.rows[0]?.path || '').trim();
              const certPassword = String(cert.rows[0]?.password || '');

              const issueDate = new Date().toISOString().slice(0, 10);

              let unsigned;
              if (typeCode === '07') {
                // Nota de crédito: needs the extra fields, validated earlier.
                const affectedTypeCode = String(affectedDocType || '').toLowerCase().includes('boleta') ? '03' : '01';
                unsigned = buildUblCreditNoteXml({
                  ruc,
                  supplierName,
                  supplierUbigeo: ubigeo,
                   supplierAddress: String(companyRow.address || ''),
                   supplierDistrict: String(companyRow.distrito || ''),
                   supplierProvince: String(companyRow.provincia || ''),
                   supplierDepartment: String(companyRow.departamento || ''),
                  customerDoc: finalClientDocument,
                  customerName: finalClientName,
                  issueDate,
                  id: code,
                  signatureId,
                  affectedDocTypeCode: affectedTypeCode,
                  affectedDocId,
                  discrepancyCode: creditNoteReasonCode,
                  discrepancyDescription: creditNoteReason,
                  lineDescription: detail,
                  subtotal: subtotalIn,
                  igv,
                  total
                });
              } else {
                unsigned = buildUblInvoiceXml({
                  ruc,
                  supplierName,
                  supplierUbigeo: ubigeo,
                   supplierAddress: String(companyRow.address || ''),
                   supplierDistrict: String(companyRow.distrito || ''),
                   supplierProvince: String(companyRow.provincia || ''),
                   supplierDepartment: String(companyRow.departamento || ''),
                  customerDoc: finalClientDocument,
                  customerName: finalClientName,
                  issueDate,
                  id: code,
                  invoiceTypeCode: typeCode,
                  signatureId,
                  lineDescription: detail,
                  subtotal: subtotalIn,
                  igv,
                  total
                });
              }

              const { privateKeyPem, certDerBase64 } = await loadPfxAsPem(certPath, certPassword);
              signedXml = signUblXml({ xml: unsigned, privateKeyPem, certDerBase64, signatureId });
              signedZipBytes = zipSingleFile(`${sunatBase}.xml`, Buffer.from(signedXml, 'utf8'));

              // Strict validation: send to SUNAT first, and only persist on acceptance.
              const cfg = await client.query(
                'SELECT endpoint, sol_user AS "solUser", sol_password AS "solPass", token FROM sunat_config WHERE company_id = $1 ORDER BY id DESC LIMIT 1',
                [companyId]
              );
              const endpoint = String(cfg.rows[0]?.endpoint || '').trim();
              const solUser = String(cfg.rows[0]?.solUser || '').trim();
              const solPass = String(cfg.rows[0]?.solPass || '').trim();
              const token = String(cfg.rows[0]?.token || '');
              const rawUser = solUser || (token.includes('|') ? token.slice(0, token.indexOf('|')).trim() : '');
              const rawPass = solPass || (token.includes('|') ? token.slice(token.indexOf('|') + 1).trim() : '');
              const soapUser = ruc && rawUser && !rawUser.startsWith(ruc) ? `${ruc}${rawUser}` : rawUser;

              // eslint-disable-next-line no-console
              console.log('[SUNAT] strict send (before persist)', {
                type,
                endpoint,
                fileName: `${sunatBase}.zip`,
                zipBytes: signedZipBytes.length
              });

              const { cdrXml } = await sendZipToSunatAndGetCdr({
                endpoint,
                username: soapUser,
                password: rawPass,
                fileName: `${sunatBase}.zip`,
                zipBytes: signedZipBytes
              });

              const parsed = parseCdrFromSunatXml(cdrXml, { ruc, docCode: code });
              if (!parsed.responseCode && !parsed.notes?.length) {
                throw badRequest('CDR inválido (sin ResponseCode/Note)', 'SUNAT_CDR_INVALID');
              }

              sunatCdrXml = cdrXml;
              sunatResponseMsg = parsed.message;
              finalSunatStatus = parsed.accepted ? 'Aceptado' : 'Rechazado';

              // eslint-disable-next-line no-console
              console.log('[SUNAT] strict CDR parsed', {
                responseCode: parsed.responseCode,
                accepted: parsed.accepted,
                message: String(parsed.message).slice(0, 220)
              });

              if (!parsed.accepted) {
                throw badRequest(`SUNAT rechazó el comprobante: ${parsed.message}`, 'SUNAT_REJECTED');
              }
            }

          // Create files on disk (C:\Sunat - Sistema\<cliente>\<documento>\...)
              const artifacts = await createBillingArtifacts({
               baseDir: process.env.SUNAT_SYSTEM_DIR,
               company: {
                 name: String(companyRow.name || ''),
                 ruc: String(companyRow.ruc || ''),
                 address: String(companyRow.address || ''),
                 distrito: String(companyRow.distrito || ''),
                 provincia: String(companyRow.provincia || ''),
                 departamento: String(companyRow.departamento || '')
               },
                clientName: finalClientName,
                clientDocument: finalClientDocument,
               clientAddress,
               code,
               fileBaseName: sunatBase,
               type,
               issueDate: new Date().toISOString().slice(0, 10),
               order: orderRow,
               sunat: {
                 status: shouldSendSunat ? finalSunatStatus : 'Borrador',
                 channel,
                 response: shouldSendSunat
                   ? sunatResponseMsg
                   : type === 'Nota de venta'
                     ? 'No aplica (nota de venta)'
                     : 'Pendiente de envío'
               },
               creditNote: type === 'Nota de crédito'
                 ? {
                     affectedDocId,
                     reasonCode: creditNoteReasonCode,
                     reason: creditNoteReason
                   }
                 : null,
               detail,
               subtotal: subtotalIn,
               igv,
               total
             });

            // Overwrite placeholder XML/ZIP with the real signed UBL if needed.
            if (signedXml && signedZipBytes) {
              await fs.writeFile(artifacts.xmlPath, signedXml, 'utf8');
              await fs.writeFile(artifacts.zipPath, signedZipBytes);
            }

            if (sunatCdrXml) {
              await fs.writeFile(artifacts.cdrPath, sunatCdrXml, 'utf8');
            }

            let q;
            try {
                q = await client.query(
              `INSERT INTO billing_documents(
                 type, client_id, order_id, client_document, client_name,
                 detail, subtotal, igv, total,
                 series, correlative,
                 xml_path, zip_path, pdf_path, cdr_path,
                 certificate_path, channel, sunat_status, response
                 , affected_doc_type, affected_doc_id, credit_note_reason_code, credit_note_reason
               ) VALUES (
                 $1::billing_doc_type, $2, $3, $4, $5,
                 $6, $7, $8, $9,
                 $10, $11,
                 $12, $13, $14, $15,
                 $16, $17::sunat_channel, $18::sunat_status, $19,
                 $20, $21, $22, $23
               )
               RETURNING id`,
               [
                type,
                clientId,
                orderId,
                 finalClientDocument,
                 finalClientName,
                detail,
                subtotalIn,
                igv,
                total,
                series,
                correlative,
                artifacts.xmlPath,
                artifacts.zipPath,
                artifacts.pdfPath,
                artifacts.cdrPath,
                certificatePath,
                channel,
                shouldSendSunat ? finalSunatStatus : 'Borrador',
                shouldSendSunat ? sunatResponseMsg : type === 'Nota de venta' ? 'No aplica (nota de venta)' : 'Pendiente de envío',
                affectedDocType,
                affectedDocId,
                creditNoteReasonCode,
                creditNoteReason
               ]
              );
            } catch (e) {
              if (e?.code === '23505' && String(e?.constraint || '') === 'billing_series_corr_uk') {
                throw badRequest(
                  `Ya existe ${type} ${series}-${String(correlative).padStart(4, '0')}. Ajusta el correlativo inicial en Configuración -> Series y vuelve a intentar.`,
                  'BILLING_DUPLICATE_NUMBER'
                );
              }
              throw e;
            }
            await client.query('COMMIT');
            return { id: q.rows[0].id, series, correlative, total, igv, shouldSendSunat };
          } catch (e) {
            await client.query('ROLLBACK');
            throw e;
          }
        });

      res.status(201).json({ id: created.id });
    })
  );

  r.put(
    '/billing-documents/:id',
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) throw badRequest('id inválido');
      const b = req.body || {};

      const sunatStatus = b.sunatStatus == null ? null : String(b.sunatStatus).trim();
      const response = b.response == null ? null : String(b.response);
      const channel = b.channel == null ? null : String(b.channel).trim();

      const out = await withClient(async (client) => {
        const q = await client.query(
          `UPDATE billing_documents
           SET sunat_status = COALESCE($1::sunat_status, sunat_status),
               response = COALESCE($2, response),
               channel = COALESCE($3::sunat_channel, channel)
           WHERE id = $4
           RETURNING id`,
          [sunatStatus, response, channel, id]
        );

        const docId = q.rows[0]?.id ?? null;
        if (!docId) return null;

        // Keep the CDR file in sync with the DB status.
        try {
          const d = await client.query(
            `SELECT series, correlative, cdr_path AS "cdrPath", sunat_status AS "sunatStatus", response
             FROM billing_documents
             WHERE id = $1`,
            [docId]
          );
          const row = d.rows[0];
          if (row?.cdrPath) {
            const code = `${row.series}-${String(row.correlative).padStart(4, '0')}`;
            const xml = buildCdrXml({ code, sunatStatus: row.sunatStatus, response: row.response });
            const dir = path.dirname(String(row.cdrPath));
            await fs.mkdir(dir, { recursive: true });
            await fs.writeFile(String(row.cdrPath), xml, 'utf8');
          }
        } catch {
          // Best-effort, don't block the API.
        }

        return docId;
      });

      if (!out) throw notFound('Documento no encontrado');
      res.json({ ok: true });
    })
  );

  // Server-side send to SUNAT SOAP (avoids browser CORS).
  // Uses /config/sunat token as "USUARIO|CLAVE" (SOL).
  r.post(
    '/billing-documents/:id/send-sunat',
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) throw badRequest('id inválido');

      const channelIn = req.body?.channel == null ? null : String(req.body.channel).trim();

      const result = await withClient(async (client) => {
        const companyId = await getCompanyId(client, '');

         let cfg;
         try {
           cfg = await client.query(
             'SELECT environment, endpoint, token, sol_user AS "solUser", sol_password AS "solPass" FROM sunat_config WHERE company_id = $1 ORDER BY id DESC LIMIT 1',
             [companyId]
           );
         } catch (e) {
           if (e?.code === '42703') {
             await client.query("ALTER TABLE sunat_config ADD COLUMN IF NOT EXISTS sol_user TEXT NOT NULL DEFAULT ''");
             await client.query("ALTER TABLE sunat_config ADD COLUMN IF NOT EXISTS sol_password TEXT NOT NULL DEFAULT ''");
             cfg = await client.query(
               'SELECT environment, endpoint, token, sol_user AS "solUser", sol_password AS "solPass" FROM sunat_config WHERE company_id = $1 ORDER BY id DESC LIMIT 1',
               [companyId]
             );
           } else {
             throw e;
           }
         }
        const env = String(cfg.rows[0]?.environment || 'Prueba');
        const endpoint = String(cfg.rows[0]?.endpoint || '').trim();
        const token = String(cfg.rows[0]?.token || '');

        // Validate config and prerequisites, but do not hard-fail: persist a clear response.
        if (!endpoint) {
          const msg = 'Pendiente de envío (sin endpoint configurado)';
          await updateBillingStatusAndCdr(client, id, 'Borrador', msg, channelIn);
          return { ok: false, sunatStatus: 'Borrador', response: msg };
        }

        const solUser = String(cfg.rows[0]?.solUser || '').trim();
        const solPass = String(cfg.rows[0]?.solPass || '').trim();
        const creds = solUser && solPass ? { username: solUser, password: solPass } : parseSunatToken(token);
        if (!creds) {
          const msg = 'Pendiente de envío (sin credenciales SOL: usa USUARIO|CLAVE)';
          await updateBillingStatusAndCdr(client, id, 'Borrador', msg, channelIn);
          return { ok: false, sunatStatus: 'Borrador', response: msg };
        }

        let built;
        try {
          built = await buildAndPersistSunatZipForDoc(client, companyId, id);
        } catch (e) {
          const msg = String(e?.message || e || 'No se pudo generar UBL');
          // eslint-disable-next-line no-console
          console.error('[SUNAT] build/sign failed', { id, msg });
          await updateBillingStatusAndCdr(client, id, 'Rechazado', msg, channelIn);
          return { ok: false, sunatStatus: 'Rechazado', response: msg };
        }

        const ruc = String(built.ruc || '').trim();
        const typeCode = String(built.typeCode || '').trim();
        const code = String(built.code || '').trim();
        const zipBytes = built.zipBytes;
        const fileName = `${ruc}-${typeCode}-${code}.zip`;

        // SUNAT user is usually "RUC + SOL_USER". If UI stored only SOL user, prefix it.
        const rawUser = String(creds.username || '').trim();
        const soapUser = ruc && rawUser && !rawUser.startsWith(ruc) ? `${ruc}${rawUser}` : rawUser;

        const envelope = buildSunatSoapEnvelope({
          username: soapUser,
          password: creds.password,
          fileName,
          contentBase64: Buffer.from(zipBytes).toString('base64')
        });

        // eslint-disable-next-line no-console
        console.log('[SUNAT] sending', { id, env, endpoint, fileName, zipBytes: zipBytes.length });

        let resp;
        try {
          resp = await fetch(endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'text/xml; charset=utf-8',
              SOAPAction: 'sendBill'
            },
            body: envelope
          });
        } catch (e) {
          const msg = `Pendiente de envío (error de conexión): ${String(e?.message || e || '').trim() || 'sin detalle'}`;
          await updateBillingStatusAndCdr(client, id, 'Borrador', msg, channelIn);
          return { ok: false, sunatStatus: 'Borrador', response: msg };
        }

        const text = await resp.text();
        const fault = parseSoapTag(text, 'faultstring') || parseSoapTag(text, 'faultcode');
        const appResp = parseSoapTag(text, 'applicationResponse');

        // eslint-disable-next-line no-console
        if (!resp.ok || fault) {
          console.log('[SUNAT] soap fault/raw', {
            id,
            http: resp.status,
            fault: fault ? String(fault).slice(0, 400) : '',
            body: String(text || '').slice(0, 1200)
          });
        }

        let sunatStatus = resp.ok && appResp ? 'Aceptado' : 'Rechazado';
        let responseMsg = resp.ok && appResp ? 'CDR recibido' : fault || `SUNAT respondió HTTP ${resp.status}`;

        let cdrXmlOverride = null;

        // If SUNAT returned a CDR (base64 zip), persist it and derive status.
        if (appResp) {
          try {
            const zipCdr = Buffer.from(String(appResp).trim(), 'base64');
            const { fileName, fileBytes, uncompressedSize } = unzipSingleFile(zipCdr);
            const cdrXml = fileBytes.toString('utf8');

            // eslint-disable-next-line no-console
            console.log('[SUNAT] CDR zip', { id, fileName, uncompressedSize, zipBytes: zipCdr.length });

            const parsed = parseCdrFromSunatXml(cdrXml, { ruc, docCode: code });
            if (!parsed.responseCode && !parsed.description) {
              throw new Error('CDR inválido (sin ResponseCode/Description)');
            }
            sunatStatus = parsed.accepted ? 'Aceptado' : 'Rechazado';
            responseMsg = parsed.message;
            cdrXmlOverride = cdrXml;

            // eslint-disable-next-line no-console
            console.log('[SUNAT] CDR parsed', {
              id,
              responseCode: parsed.responseCode,
              referenceId: parsed.referenceId,
              receiverRuc: parsed.receiverRuc,
              accepted: parsed.accepted,
              message: String(parsed.message).slice(0, 200)
            });

            if (!parsed.responseCode && !parsed.description) {
              // eslint-disable-next-line no-console
              console.log('[SUNAT] CDR raw (first 800 chars)', { id, cdr: String(cdrXml).slice(0, 800) });
            }
          } catch (e) {
            responseMsg = `CDR recibido pero no se pudo procesar: ${String(e?.message || e || '')}`;
            sunatStatus = 'Rechazado';
          }
        }

        // eslint-disable-next-line no-console
        console.log('[SUNAT] result', { id, http: resp.status, ok: resp.ok, sunatStatus, responseMsg });

        await updateBillingStatusAndCdr(client, id, sunatStatus, responseMsg, channelIn, cdrXmlOverride);
        return { ok: true, sunatStatus, response: responseMsg };
      });

      res.json(result);
    })
  );

  r.delete(
    '/billing-documents/:id',
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) throw badRequest('id inválido');
      const out = await withClient(async (client) => {
        const q = await client.query('DELETE FROM billing_documents WHERE id = $1 RETURNING id', [id]);
        return q.rows[0]?.id ?? null;
      });
      if (!out) throw notFound('Documento no encontrado');
      res.json({ ok: true });
    })
  );

  return r;
}

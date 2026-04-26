import { Router } from 'express';

import { asyncHandler } from '../middleware/asyncHandler.js';
import { badRequest, unauthorized } from '../util/httpError.js';
import { withClient } from '../db/pool.js';
import { getCompanyId } from '../db/company.js';

async function ensureDocumentSeriesSchema(client) {
  // Add scope to support separate series for credit notes affecting Factura/Boleta.
  await client.query("ALTER TABLE document_series ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT ''");

  // If the PK is still (company_id, doc_type), expand it to include scope.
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

  // Wrapper + scoped functions.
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
        WHERE ds.company_id = p_company_id
          AND ds.doc_type = p_doc_type
          AND ds.scope = COALESCE(p_scope, '')
      ) THEN
        IF p_password IS NULL OR NOT check_series_admin_password(p_password) THEN
          RAISE EXCEPTION 'PASSWORD_REQUIRED'
            USING ERRCODE = '28000',
                  DETAIL = 'Esta serie ya fue configurada. Para cambiarla se requiere password.';
        END IF;

        UPDATE document_series
        SET series = btrim(p_series),
            next_correlative = p_next_correlative,
            updated_at = NOW()
        WHERE company_id = p_company_id
          AND doc_type = p_doc_type
          AND scope = COALESCE(p_scope, '');
      ELSE
        INSERT INTO document_series(company_id, doc_type, scope, series, next_correlative)
        VALUES (p_company_id, p_doc_type, COALESCE(p_scope, ''), btrim(p_series), p_next_correlative);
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
    DECLARE
      v_series TEXT;
      v_corr INTEGER;
    BEGIN
      SELECT ds.series, ds.next_correlative
      INTO v_series, v_corr
      FROM document_series ds
      WHERE ds.company_id = p_company_id
        AND ds.doc_type = p_doc_type
        AND ds.scope = COALESCE(p_scope, '')
      FOR UPDATE;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'SERIES_NOT_CONFIGURED'
          USING ERRCODE = '22023',
                DETAIL = 'Configura la serie del comprobante antes de emitir.';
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

      UPDATE document_series
      SET next_correlative = v_corr + 1,
          updated_at = NOW()
      WHERE company_id = p_company_id
        AND doc_type = p_doc_type
        AND scope = COALESCE(p_scope, '');

      RETURN QUERY SELECT v_series, v_corr;
    END;
    $$ LANGUAGE plpgsql;
  `);

  // Backward compatible wrappers (scope = '')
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

export function documentSeriesRouter() {
  const r = Router();

  r.get(
    '/document-series',
    asyncHandler(async (req, res) => {
      const companyRuc = String(req.query.companyRuc || '').trim();
      const result = await withClient(async (client) => {
        const companyId = await getCompanyId(client, companyRuc);
        await ensureDocumentSeriesSchema(client);
        const q = await client.query(
          'SELECT doc_type AS "docType", scope, series, next_correlative AS "nextCorrelative" FROM document_series WHERE company_id = $1 ORDER BY doc_type, scope',
          [companyId]
        );
        return { companyId, items: q.rows };
      });

      res.json(result);
    })
  );

  r.post(
    '/document-series/check-password',
    asyncHandler(async (req, res) => {
      const password = req.body?.password == null ? '' : String(req.body.password);
      const ok = await withClient(async (client) => {
        const q = await client.query('SELECT check_series_admin_password($1) AS ok', [password]);
        return Boolean(q.rows[0]?.ok);
      });
      res.json({ ok });
    })
  );

  r.post(
    '/document-series/set',
    asyncHandler(async (req, res) => {
      const body = req.body || {};
      const docType = String(body.docType || '').trim();
      const scope = body.scope == null ? '' : String(body.scope).trim();
      const series = String(body.series || '').trim();
      const nextCorrelative = Number(body.nextCorrelative || 1);
      const password = body.password == null ? null : String(body.password);
      const companyRuc = body.companyRuc == null ? '' : String(body.companyRuc);

      if (!docType) throw badRequest('docType es requerido');
      if (!series) throw badRequest('series es requerida');
      if (!Number.isFinite(nextCorrelative) || nextCorrelative < 1) throw badRequest('nextCorrelative debe ser >= 1');

      try {
        await withClient(async (client) => {
          const companyId = await getCompanyId(client, companyRuc);
          await ensureDocumentSeriesSchema(client);
          await client.query('SELECT set_document_series_scoped($1, $2::billing_doc_type, $3, $4, $5, $6)', [
            companyId,
            docType,
            scope,
            series,
            nextCorrelative,
            password
          ]);
        });
      } catch (e) {
        if (e?.code === '28000') throw unauthorized('Password requerido/incorrecto.', 'PASSWORD_REQUIRED');
        throw e;
      }

      res.json({ ok: true });
    })
  );

  r.post(
    '/document-series/allocate',
    asyncHandler(async (req, res) => {
      const docType = String(req.body?.docType || '').trim();
      const scope = req.body?.scope == null ? '' : String(req.body.scope).trim();
      const companyRuc = req.body?.companyRuc == null ? '' : String(req.body.companyRuc);
      if (!docType) throw badRequest('docType es requerido');

      const out = await withClient(async (client) => {
        const companyId = await getCompanyId(client, companyRuc);
        await ensureDocumentSeriesSchema(client);
        const q = await client.query('SELECT * FROM allocate_document_number_scoped($1, $2::billing_doc_type, $3)', [companyId, docType, scope]);
        const row = q.rows[0];
        if (!row) throw new Error('No se pudo asignar numeración');
        return { series: row.series, correlative: row.correlative };
      });
      res.json(out);
    })
  );

  return r;
}

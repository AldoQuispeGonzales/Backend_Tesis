import { withClient } from './pool.js';

// Idempotent schema patcher.
// This project is often run against an existing DB created from an older SQL dump.
// We keep the API working by ensuring required columns/functions exist.

export async function ensureSchema() {
  await withClient(async (client) => {
    // Needed for crypt() used by password checks.
    await client.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');

    // ---- SUNAT config: SOL creds columns ----
    await client.query("ALTER TABLE sunat_config ADD COLUMN IF NOT EXISTS sol_user TEXT NOT NULL DEFAULT ''");
    await client.query("ALTER TABLE sunat_config ADD COLUMN IF NOT EXISTS sol_password TEXT NOT NULL DEFAULT ''");

    // Keep only the most recent row per company to allow unique index.
    await client.query(`
      DELETE FROM sunat_config a
      USING sunat_config b
      WHERE a.company_id = b.company_id
        AND a.id < b.id
    `);
    await client.query('CREATE UNIQUE INDEX IF NOT EXISTS sunat_config_company_uk ON sunat_config(company_id)');

    // ---- Company: ubigeo ----
    await client.query("ALTER TABLE company ADD COLUMN IF NOT EXISTS ubigeo TEXT NOT NULL DEFAULT ''");

    // ---- Billing: credit note reference fields ----
    await client.query("ALTER TABLE billing_documents ADD COLUMN IF NOT EXISTS affected_doc_type TEXT NOT NULL DEFAULT ''");
    await client.query("ALTER TABLE billing_documents ADD COLUMN IF NOT EXISTS affected_doc_id TEXT NOT NULL DEFAULT ''");
    await client.query("ALTER TABLE billing_documents ADD COLUMN IF NOT EXISTS credit_note_reason_code TEXT NOT NULL DEFAULT ''");
    await client.query("ALTER TABLE billing_documents ADD COLUMN IF NOT EXISTS credit_note_reason TEXT NOT NULL DEFAULT ''");

    // ---- Series & numbering ----
    // Ensure enum includes Nota de venta if DB was created from older SQL.
    try {
      await client.query("ALTER TYPE billing_doc_type ADD VALUE IF NOT EXISTS 'Nota de venta'");
    } catch {
      // ignore (type may not exist yet in some setups)
    }

    await client.query(`
      CREATE TABLE IF NOT EXISTS system_secrets (
        name TEXT PRIMARY KEY,
        secret_hash TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    // Password fijo solicitado: AluQen+
    await client.query(
      "INSERT INTO system_secrets(name, secret_hash) VALUES ('series_admin_password', crypt('AluQen+', gen_salt('bf', 10))) ON CONFLICT (name) DO UPDATE SET secret_hash = EXCLUDED.secret_hash"
    );

    await client.query(`
      CREATE OR REPLACE FUNCTION check_series_admin_password(p_password TEXT)
      RETURNS BOOLEAN AS $$
      DECLARE
        h TEXT;
      BEGIN
        SELECT secret_hash INTO h
        FROM system_secrets
        WHERE name = 'series_admin_password';
        IF h IS NULL THEN
          RETURN FALSE;
        END IF;
        RETURN crypt(COALESCE(p_password, ''), h) = h;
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

    // Expand PK if legacy (company_id, doc_type).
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

    // Optional updated_at trigger if function exists.
    try {
      await client.query(
        "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='document_series_set_updated_at') THEN EXECUTE 'CREATE TRIGGER document_series_set_updated_at BEFORE UPDATE ON document_series FOR EACH ROW EXECUTE FUNCTION set_updated_at()'; END IF; END $$;"
      );
    } catch {
      // Ignore if set_updated_at isn't present (older installs).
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
      DECLARE
        v_scope TEXT;
      BEGIN
        v_scope := COALESCE(p_scope, '');
        IF p_next_correlative IS NULL OR p_next_correlative < 1 THEN
          RAISE EXCEPTION 'next_correlative debe ser >= 1';
        END IF;
        IF p_series IS NULL OR btrim(p_series) = '' THEN
          RAISE EXCEPTION 'series es obligatoria';
        END IF;

        IF EXISTS (
          SELECT 1 FROM document_series ds
          WHERE ds.company_id=p_company_id AND ds.doc_type=p_doc_type AND ds.scope=v_scope
        ) THEN
          IF p_password IS NULL OR NOT check_series_admin_password(p_password) THEN
            RAISE EXCEPTION 'PASSWORD_REQUIRED'
              USING ERRCODE = '28000',
                    DETAIL = 'Esta serie ya fue configurada. Para cambiarla se requiere password.';
          END IF;

          DELETE FROM document_series
          WHERE company_id=p_company_id AND doc_type=p_doc_type AND scope=v_scope;
        END IF;

        INSERT INTO document_series(company_id, doc_type, scope, series, next_correlative)
        VALUES (p_company_id, p_doc_type, v_scope, btrim(p_series), p_next_correlative);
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
        v_scope TEXT;
      BEGIN
        v_scope := COALESCE(p_scope, '');
        SELECT ds.series, ds.next_correlative
        INTO v_series, v_corr
        FROM document_series ds
        WHERE ds.company_id=p_company_id AND ds.doc_type=p_doc_type AND ds.scope=v_scope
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
        WHERE company_id=p_company_id AND doc_type=p_doc_type AND scope=v_scope;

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

    // ---- App notifications (enterprise) ----
    await client.query(`
      CREATE TABLE IF NOT EXISTS app_notifications (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
        message TEXT NOT NULL,
        level TEXT NOT NULL DEFAULT 'success',
        source TEXT NOT NULL DEFAULT '',
        entity_type TEXT NOT NULL DEFAULT '',
        entity_id TEXT NOT NULL DEFAULT '',
        dedupe_key TEXT NOT NULL DEFAULT '',
        payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        read_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    await client.query('CREATE INDEX IF NOT EXISTS app_notifications_user_created_idx ON app_notifications(user_id, created_at DESC)');
    await client.query('CREATE INDEX IF NOT EXISTS app_notifications_user_unread_idx ON app_notifications(user_id, read_at)');
    await client.query(
      "CREATE UNIQUE INDEX IF NOT EXISTS app_notifications_user_dedupe_uk ON app_notifications(user_id, dedupe_key) WHERE dedupe_key <> ''"
    );

    // ---- Auth bootstrap (roles/permissions/admin/password hash) ----
    await client.query('ALTER TABLE app_users ADD COLUMN IF NOT EXISTS password_hash TEXT');
    await client.query('ALTER TABLE app_users ADD COLUMN IF NOT EXISTS is_temporary BOOLEAN NOT NULL DEFAULT FALSE');
    await client.query('ALTER TABLE app_users ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NULL');

    await client.query(`
      ALTER TABLE app_users DROP CONSTRAINT IF EXISTS app_users_temp_exp_ck
    `);
    await client.query(`
      ALTER TABLE app_users
      ADD CONSTRAINT app_users_temp_exp_ck CHECK (
        (is_temporary = FALSE AND expires_at IS NULL)
        OR (is_temporary = TRUE AND expires_at IS NOT NULL)
      )
    `);

    await client.query(`
      INSERT INTO roles(name, description)
      VALUES
        ('Admin', 'Acceso completo al sistema'),
        ('Operador', 'Gestión de pedidos, clientes y facturación'),
        ('Chofer', 'Solo visualización de rutas asignadas')
      ON CONFLICT (name) DO NOTHING
    `);

    await client.query(`
      INSERT INTO permissions(module, description, type)
      VALUES
        ('dashboard', 'Vista general', 'read'),
        ('clients', 'Gestión de clientes', 'write'),
        ('orders', 'Gestión de pedidos', 'write'),
        ('billing', 'Facturación electrónica', 'write'),
        ('reports', 'Reportes', 'read'),
        ('config', 'Configuración', 'admin'),
        ('users', 'Gestión de usuarios', 'admin'),
        ('routes', 'Rutas y asignaciones', 'read')
      ON CONFLICT (module, type) DO NOTHING
    `);

    await client.query(`
      WITH r AS (
        SELECT id, name FROM roles
      ), p AS (
        SELECT id, module FROM permissions
      )
      INSERT INTO role_permissions(role_id, permission_id)
      SELECT r.id, p.id
      FROM r
      JOIN p ON TRUE
      WHERE
        (r.name = 'Admin')
        OR (r.name = 'Operador' AND p.module IN ('dashboard','clients','orders','billing','reports','routes'))
        OR (r.name = 'Chofer' AND p.module IN ('routes','dashboard'))
      ON CONFLICT DO NOTHING
    `);

    await client.query(`
      INSERT INTO app_users(username, email, role_id, status, password_hash, last_login_at)
      SELECT 'admin', 'admin@empresa.com', r.id, 'Activo', crypt('admin123', gen_salt('bf', 10)), NOW()
      FROM roles r
      WHERE r.name = 'Admin'
      ON CONFLICT (username) DO UPDATE
      SET password_hash = EXCLUDED.password_hash,
          role_id = EXCLUDED.role_id
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS auth_refresh_tokens (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        revoked_at TIMESTAMPTZ NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_used_at TIMESTAMPTZ NULL,
        user_agent TEXT NOT NULL DEFAULT '',
        ip TEXT NOT NULL DEFAULT ''
      )
    `);
    await client.query('CREATE INDEX IF NOT EXISTS auth_refresh_tokens_user_idx ON auth_refresh_tokens(user_id, created_at DESC)');
    await client.query('CREATE INDEX IF NOT EXISTS auth_refresh_tokens_active_idx ON auth_refresh_tokens(user_id, revoked_at, expires_at)');

    await client.query(`
      CREATE TABLE IF NOT EXISTS auth_audit_log (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NULL REFERENCES app_users(id) ON DELETE SET NULL,
        username TEXT NOT NULL DEFAULT '',
        event_type TEXT NOT NULL,
        success BOOLEAN NOT NULL,
        ip TEXT NOT NULL DEFAULT '',
        user_agent TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL DEFAULT '',
        details JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query('CREATE INDEX IF NOT EXISTS auth_audit_log_created_idx ON auth_audit_log(created_at DESC)');
    await client.query('CREATE INDEX IF NOT EXISTS auth_audit_log_user_idx ON auth_audit_log(user_id, created_at DESC)');
    await client.query('CREATE INDEX IF NOT EXISTS auth_audit_log_event_idx ON auth_audit_log(event_type, created_at DESC)');
  });
}

-- LLD 1 conventions: extensions and the RLS template used by every tenant-owned table.

CREATE EXTENSION IF NOT EXISTS pg_trgm;          -- customer search (LLD 1 §4, FR-CUS-03)

-- "Template applied to every tenant-owned table T by the migration helper" (LLD 1 §2, ADR-009).
-- NULLIF: after a transaction that set app.tenant_id, the connection reads it as '' rather than
-- NULL; without NULLIF the cast would raise instead of hiding every row (ADR-012).
CREATE FUNCTION enable_tenant_rls(tbl regclass, tenant_column name DEFAULT 'tenant_id')
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
  EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
  EXECUTE format(
    'CREATE POLICY tenant_isolation ON %1$s
       USING      (%2$I = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)
       WITH CHECK (%2$I = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)',
    tbl, tenant_column);
END $$;
REVOKE EXECUTE ON FUNCTION enable_tenant_rls(regclass, name) FROM PUBLIC;

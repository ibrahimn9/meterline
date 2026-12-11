-- ADR-015: lookups that must run before the tenant is known.
-- Ingest authenticates a request by the hash of its API key, but every table is under forced RLS
-- and the tenant is what the key tells us. The lookup runs in a SECURITY DEFINER function owned by
-- meterline_resolver: a NOLOGIN role nobody can switch to, allowed to read api_keys (and nothing
-- else) through a policy that applies only to that role.

GRANT SELECT ON api_keys TO meterline_resolver;
CREATE POLICY api_key_resolver ON api_keys FOR SELECT TO meterline_resolver USING (true);

CREATE FUNCTION resolve_api_key(p_key_hash bytea)
RETURNS TABLE (key_id uuid, tenant_id uuid, scope api_key_scope,
               expires_at timestamptz, revoked_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT k.id, k.tenant_id, k.scope, k.expires_at, k.revoked_at
  FROM public.api_keys k
  WHERE k.key_hash = p_key_hash
$$;
ALTER FUNCTION resolve_api_key(bytea) OWNER TO meterline_resolver;
REVOKE ALL ON FUNCTION resolve_api_key(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_api_key(bytea) TO meterline_app;

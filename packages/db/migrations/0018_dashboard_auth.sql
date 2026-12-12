-- ADR-024: dashboard sign-in (FR-TEN-02, LLD 6 §1). A login names an email, and a request carries
-- a session cookie, before any tenant is known; both lookups run in SECURITY DEFINER functions
-- owned by meterline_resolver, as resolve_api_key does (ADR-015). The resolver role reads
-- admin_users and sessions only through policies that apply to that role.

GRANT SELECT ON admin_users, sessions TO meterline_resolver;
CREATE POLICY login_resolver ON admin_users FOR SELECT TO meterline_resolver USING (true);
CREATE POLICY session_resolver ON sessions FOR SELECT TO meterline_resolver USING (true);

-- Emails are stored lower-cased (LLD 1 §3.1).
CREATE FUNCTION resolve_login(p_email text)
RETURNS TABLE (user_id uuid, tenant_id uuid, password_hash text, locked_until timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT u.id, u.tenant_id, u.password_hash, u.locked_until
  FROM public.admin_users u
  WHERE u.email = lower(p_email)
$$;
ALTER FUNCTION resolve_login(text) OWNER TO meterline_resolver;
REVOKE ALL ON FUNCTION resolve_login(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_login(text) TO meterline_app;

-- p_id is SHA-256 of the cookie token; expired sessions are returned too, the caller decides.
CREATE FUNCTION resolve_session(p_id bytea)
RETURNS TABLE (tenant_id uuid, user_id uuid, csrf_token text, expires_at timestamptz,
               created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT s.tenant_id, s.user_id, s.csrf_token, s.expires_at, s.created_at
  FROM public.sessions s
  WHERE s.id = p_id
$$;
ALTER FUNCTION resolve_session(bytea) OWNER TO meterline_resolver;
REVOKE ALL ON FUNCTION resolve_session(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_session(bytea) TO meterline_app;

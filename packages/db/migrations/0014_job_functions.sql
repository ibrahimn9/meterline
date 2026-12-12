-- ADR-020, LLD 4 §4.1: the worker's cron tasks scan across tenants. meterline_system has no
-- table grants and no BYPASSRLS; it calls these SECURITY DEFINER functions, owned by the NOLOGIN
-- role meterline_jobs, whose policies apply to that role only (the ADR-015 resolver pattern).
-- Each function returns ids, or changes one narrowly defined thing; the per-tenant work then runs
-- as meterline_app with app.tenant_id set.

GRANT SELECT ON tenants TO meterline_jobs;
CREATE POLICY meterline_jobs ON tenants FOR SELECT TO meterline_jobs USING (true);

GRANT SELECT, UPDATE ON subscriptions TO meterline_jobs;
CREATE POLICY meterline_jobs ON subscriptions FOR ALL TO meterline_jobs USING (true) WITH CHECK (true);

GRANT SELECT ON invoices TO meterline_jobs;
CREATE POLICY meterline_jobs ON invoices FOR SELECT TO meterline_jobs USING (true);

GRANT SELECT, DELETE ON idempotency_keys TO meterline_jobs;
CREATE POLICY meterline_jobs ON idempotency_keys FOR ALL TO meterline_jobs USING (true);

-- LLD 4 §4.1: periods whose grace window has passed and that have no invoice yet.
CREATE FUNCTION due_period_closes(p_now timestamptz)
RETURNS TABLE (tenant_id uuid, subscription_id uuid, period_start timestamptz,
               period_end timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT s.tenant_id, s.id, s.current_period_start, s.current_period_end
  FROM public.subscriptions s JOIN public.tenants t ON t.id = s.tenant_id
  WHERE s.status IN ('active', 'terminating')
    AND s.current_period_end + make_interval(hours => t.grace_hours) <= p_now
    AND NOT EXISTS (SELECT 1 FROM public.invoices i
                    WHERE i.subscription_id = s.id AND i.period_start = s.current_period_start)
  ORDER BY s.current_period_end
$$;

-- BR-40: a subscription created with a future start becomes active when that start arrives.
CREATE FUNCTION activate_due_subscriptions(p_now timestamptz)
RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  WITH activated AS (
    UPDATE public.subscriptions SET status = 'active'
    WHERE status = 'pending' AND started_at <= p_now
    RETURNING 1
  )
  SELECT count(*)::integer FROM activated
$$;

-- LLD 6 §1: Idempotency-Key rows older than the window no longer count; drop them.
CREATE FUNCTION prune_idempotency_keys(p_before timestamptz)
RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  WITH pruned AS (
    DELETE FROM public.idempotency_keys WHERE created_at < p_before RETURNING 1
  )
  SELECT count(*)::integer FROM pruned
$$;

ALTER FUNCTION due_period_closes(timestamptz) OWNER TO meterline_jobs;
ALTER FUNCTION activate_due_subscriptions(timestamptz) OWNER TO meterline_jobs;
ALTER FUNCTION prune_idempotency_keys(timestamptz) OWNER TO meterline_jobs;
REVOKE ALL ON FUNCTION due_period_closes(timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION activate_due_subscriptions(timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION prune_idempotency_keys(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION due_period_closes(timestamptz) TO meterline_system;
GRANT EXECUTE ON FUNCTION activate_due_subscriptions(timestamptz) TO meterline_system;
GRANT EXECUTE ON FUNCTION prune_idempotency_keys(timestamptz) TO meterline_system;

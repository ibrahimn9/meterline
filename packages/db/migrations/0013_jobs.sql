-- ADR-007: side effects are enqueued with graphile_worker.add_job in the same transaction as the
-- state change that causes them. Tenant transactions (meterline_app) get no access to the job
-- tables; they call enqueue_job, which
--   * runs only inside a tenant transaction (app.tenant_id set),
--   * accepts only the tasks a tenant change may cause,
--   * requires payload.tenantId to be that tenant, so a job always acts for the tenant that
--     queued it,
--   * namespaces the job key with the tenant, so no tenant can replace another tenant's job.
-- The function is owned by meterline_owner, which owns graphile-worker's schema (installed by the
-- migration runner after these files) and has no BYPASSRLS; plpgsql resolves
-- graphile_worker.add_job when called, so this file can run before that schema exists.

CREATE FUNCTION enqueue_job(
  p_task         text,
  p_payload      jsonb,
  p_run_at       timestamptz DEFAULT NULL,
  p_job_key      text DEFAULT NULL,
  p_queue        text DEFAULT NULL,
  p_max_attempts integer DEFAULT 25
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_tenant uuid := NULLIF(current_setting('app.tenant_id', true), '')::uuid;
BEGIN
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'enqueue_job runs inside a tenant transaction'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_task NOT IN ('close_period', 'charge_invoice', 'emit_webhook', 'sync_stripe_customer') THEN
    RAISE EXCEPTION 'task % cannot be enqueued from a tenant transaction', p_task
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (p_payload ->> 'tenantId') IS DISTINCT FROM v_tenant::text THEN
    RAISE EXCEPTION 'job payload tenantId must be the transaction''s tenant'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM graphile_worker.add_job(
    identifier   => p_task,
    payload      => p_payload::json,
    queue_name   => p_queue,
    run_at       => p_run_at,
    max_attempts => p_max_attempts,
    job_key      => CASE WHEN p_job_key IS NULL THEN NULL ELSE v_tenant::text || ':' || p_job_key END
  );
END $$;
REVOKE ALL ON FUNCTION enqueue_job(text, jsonb, timestamptz, text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION enqueue_job(text, jsonb, timestamptz, text, text, integer) TO meterline_app;

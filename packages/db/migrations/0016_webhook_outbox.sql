-- ADR-022: outgoing webhooks are written in the business transaction (LLD 5 §B.1).

-- DELETE /v1/webhook-endpoints/{id} (LLD 6 §2). Deliveries and their attempts reference the
-- endpoint and are kept as the delivery log, so a deleted endpoint is marked, not removed;
-- meterline_app has no DELETE on the webhook tables (migration 0009).
ALTER TABLE webhook_endpoints ADD COLUMN deleted_at timestamptz;
CREATE INDEX webhook_endpoints_live ON webhook_endpoints (tenant_id) WHERE deleted_at IS NULL;
CREATE INDEX webhook_deliveries_by_message ON webhook_deliveries (message_id);

-- The emitter queues deliver_webhook itself; there is no emit_webhook job any more.
-- Same body as migration 0013 apart from the allow-list.
CREATE OR REPLACE FUNCTION enqueue_job(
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
  IF p_task NOT IN ('close_period', 'charge_invoice', 'deliver_webhook', 'sync_stripe_customer') THEN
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

-- LLD 5 §B.6: an endpoint whose every delivery has failed for 5 days is disabled. The hourly cron
-- reads across tenants, so like the other job functions (migration 0014) it is owned by
-- meterline_jobs, which sees only what these policies allow.
GRANT SELECT, UPDATE ON webhook_endpoints TO meterline_jobs;
GRANT SELECT ON webhook_deliveries, webhook_attempts TO meterline_jobs;
CREATE POLICY meterline_jobs ON webhook_endpoints FOR ALL TO meterline_jobs USING (true) WITH CHECK (true);
CREATE POLICY meterline_jobs ON webhook_deliveries FOR SELECT TO meterline_jobs USING (true);
CREATE POLICY meterline_jobs ON webhook_attempts FOR SELECT TO meterline_jobs USING (true);

-- "Failing for 5 days": the first attempt after the endpoint's last 2xx (or its first attempt
-- ever, when none succeeded) is at least 5 days old, and attempts kept failing since. Returns the
-- endpoints disabled, for the log.
CREATE FUNCTION disable_failing_endpoints(p_now timestamptz)
RETURNS TABLE (tenant_id uuid, endpoint_id uuid)
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  WITH health AS (
    SELECT d.endpoint_id,
           max(a.attempted_at) FILTER (WHERE a.status_code BETWEEN 200 AND 299) AS last_ok
      FROM webhook_deliveries d JOIN webhook_attempts a ON a.delivery_id = d.id
     GROUP BY d.endpoint_id
  ), failing AS (
    SELECT h.endpoint_id
      FROM health h
     WHERE (SELECT min(a.attempted_at)
              FROM webhook_deliveries d JOIN webhook_attempts a ON a.delivery_id = d.id
             WHERE d.endpoint_id = h.endpoint_id
               AND (h.last_ok IS NULL OR a.attempted_at > h.last_ok)) <= p_now - interval '5 days'
  )
  UPDATE webhook_endpoints e
     SET status = 'disabled', disabled_reason = 'failing for 5 days'
    FROM failing f
   WHERE e.id = f.endpoint_id AND e.status = 'enabled' AND e.deleted_at IS NULL
  RETURNING e.tenant_id, e.id
$$;
ALTER FUNCTION disable_failing_endpoints(timestamptz) OWNER TO meterline_jobs;
REVOKE ALL ON FUNCTION disable_failing_endpoints(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION disable_failing_endpoints(timestamptz) TO meterline_system;

-- subscription.started (FR-WHK-02) is emitted with the activation it describes, in that
-- tenant's transaction, so the scheduler no longer activates every tenant in one statement: it
-- reads the due activations here and activates each one with withTenantTx.
DROP FUNCTION activate_due_subscriptions(timestamptz);
CREATE FUNCTION due_activations(p_now timestamptz)
RETURNS TABLE (tenant_id uuid, subscription_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT s.tenant_id, s.id FROM public.subscriptions s
   WHERE s.status = 'pending' AND s.started_at <= p_now
   ORDER BY s.started_at
$$;
ALTER FUNCTION due_activations(timestamptz) OWNER TO meterline_jobs;
REVOKE ALL ON FUNCTION due_activations(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION due_activations(timestamptz) TO meterline_system;

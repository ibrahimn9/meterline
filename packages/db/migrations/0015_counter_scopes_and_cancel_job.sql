-- ADR-021: gapless counters per scope, and tenant-checked job cancellation.

-- LLD 4 §5: credit notes are numbered <PREFIX>-CN-<YYYY>-<NNNNNN> from a counter of their own.
ALTER TABLE invoice_number_counters
  ADD COLUMN scope text NOT NULL DEFAULT 'invoice' CHECK (scope IN ('invoice', 'credit_note'));
ALTER TABLE invoice_number_counters DROP CONSTRAINT invoice_number_counters_pkey;
ALTER TABLE invoice_number_counters ADD PRIMARY KEY (tenant_id, scope, year);

-- LLD 4 §9: voiding an invoice (or marking it paid) removes its pending charge job. Like
-- enqueue_job (migration 0013), it runs only in a tenant transaction and only reaches that
-- tenant's keys. A job already running loses its key and is not retried (graphile-worker's
-- remove_job); the charge task re-checks the invoice status anyway.
CREATE FUNCTION cancel_job(p_job_key text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_tenant uuid := NULLIF(current_setting('app.tenant_id', true), '')::uuid;
BEGIN
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'cancel_job runs inside a tenant transaction'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM graphile_worker.remove_job(v_tenant::text || ':' || p_job_key);
END $$;
REVOKE ALL ON FUNCTION cancel_job(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cancel_job(text) TO meterline_app;

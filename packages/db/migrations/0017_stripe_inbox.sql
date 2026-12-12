-- ADR-023: the Stripe event inbox (LLD 5 §A.3–A.4) is a system table: events carry no tenant
-- until their object is fetched. Tenant requests lose direct access (granted in 0008) and the
-- webhook route records an event through one function, which also queues its processing in the
-- same transaction; the worker reads and closes events through two more.

REVOKE SELECT, INSERT, UPDATE ON stripe_event_inbox FROM meterline_app;

-- Owned by meterline_owner (the migration role), which owns graphile-worker's schema (ADR-020).
-- Returns false for an event already recorded: Stripe retries, and duplicates become no-ops.
CREATE FUNCTION record_stripe_event(
  p_event_id  text,
  p_type      text,
  p_object_id text,
  p_payload   jsonb
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  INSERT INTO stripe_event_inbox (stripe_event_id, type, object_id, payload)
  VALUES (p_event_id, p_type, p_object_id, p_payload)
  ON CONFLICT (stripe_event_id) DO NOTHING;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  PERFORM graphile_worker.add_job(
    identifier   => 'process_stripe_event',
    payload      => json_build_object('eventId', p_event_id),
    job_key      => 'se:' || p_event_id,
    max_attempts => 25
  );
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION record_stripe_event(text, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION record_stripe_event(text, text, text, jsonb) TO meterline_app;

GRANT SELECT, UPDATE ON stripe_event_inbox TO meterline_jobs;

CREATE FUNCTION stripe_event(p_event_id text)
RETURNS TABLE (type text, object_id text, processed_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT i.type, i.object_id, i.processed_at FROM public.stripe_event_inbox i
   WHERE i.stripe_event_id = p_event_id
$$;

CREATE FUNCTION mark_stripe_event_processed(p_event_id text, p_now timestamptz)
RETURNS void
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  UPDATE public.stripe_event_inbox SET processed_at = p_now
   WHERE stripe_event_id = p_event_id AND processed_at IS NULL
$$;

ALTER FUNCTION stripe_event(text) OWNER TO meterline_jobs;
ALTER FUNCTION mark_stripe_event_processed(text, timestamptz) OWNER TO meterline_jobs;
REVOKE ALL ON FUNCTION stripe_event(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION mark_stripe_event_processed(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION stripe_event(text) TO meterline_system;
GRANT EXECUTE ON FUNCTION mark_stripe_event_processed(text, timestamptz) TO meterline_system;

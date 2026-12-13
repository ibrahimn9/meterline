-- ADR-027, FR-ALR-01 (v1.1): usage thresholds per customer and metric, and the record that one was
-- reached in a period. The primary key of the notifications is the "once per period" rule.

CREATE TYPE usage_threshold_kind AS ENUM ('absolute', 'percent');
CREATE TABLE usage_thresholds (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  customer_id uuid NOT NULL,
  metric_id   uuid NOT NULL,
  kind        usage_threshold_kind NOT NULL,
  value       numeric(38,12) CHECK (value > 0),                    -- absolute
  percent     numeric(9,4) CHECK (percent > 0 AND percent <= 10000),  -- percent of the allowance
  allowance   numeric(38,12) CHECK (allowance > 0),                -- NULL: the plan's free units
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id),
  FOREIGN KEY (tenant_id, metric_id) REFERENCES metrics (tenant_id, id),
  CHECK ((kind = 'absolute') = (value IS NOT NULL)),
  CHECK ((kind = 'percent') = (percent IS NOT NULL)),
  CHECK (kind = 'percent' OR allowance IS NULL)
);
CREATE INDEX usage_thresholds_customer ON usage_thresholds (tenant_id, customer_id);

CREATE TABLE usage_threshold_notifications (
  threshold_id    uuid NOT NULL,
  tenant_id       uuid NOT NULL,
  subscription_id uuid NOT NULL,
  period_start    timestamptz NOT NULL,
  trigger         numeric(38,12) NOT NULL,   -- the quantity that counted as reached
  quantity        numeric(38,12) NOT NULL,   -- what was measured
  reached_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (threshold_id, period_start),
  FOREIGN KEY (tenant_id, threshold_id) REFERENCES usage_thresholds (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, subscription_id) REFERENCES subscriptions (tenant_id, id)
);

SELECT enable_tenant_rls('usage_thresholds');
SELECT enable_tenant_rls('usage_threshold_notifications');
GRANT SELECT, INSERT, DELETE ON usage_thresholds TO meterline_app;
GRANT SELECT, INSERT, DELETE ON usage_threshold_notifications TO meterline_app;

-- ADR-020 pattern: the cron lists thresholds across tenants through a SECURITY DEFINER function.
GRANT SELECT ON usage_thresholds, usage_threshold_notifications TO meterline_jobs;
CREATE POLICY meterline_jobs ON usage_thresholds FOR SELECT TO meterline_jobs USING (true);
CREATE POLICY meterline_jobs ON usage_threshold_notifications FOR SELECT TO meterline_jobs USING (true);

-- ADR-027: thresholds whose customer has a started, live subscription and that have not been
-- reached in its current period.
CREATE FUNCTION due_usage_thresholds(p_now timestamptz)
RETURNS TABLE (tenant_id uuid, threshold_id uuid, customer_id uuid, subscription_id uuid,
               period_start timestamptz, period_end timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT t.tenant_id, t.id, t.customer_id, s.id, s.current_period_start, s.current_period_end
  FROM public.usage_thresholds t
  JOIN public.subscriptions s
    ON s.tenant_id = t.tenant_id AND s.customer_id = t.customer_id
   AND s.status IN ('active', 'terminating') AND s.current_period_start <= p_now
  WHERE NOT EXISTS (SELECT 1 FROM public.usage_threshold_notifications n
                    WHERE n.threshold_id = t.id AND n.period_start = s.current_period_start)
  ORDER BY t.tenant_id, t.customer_id, t.id
$$;

ALTER FUNCTION due_usage_thresholds(timestamptz) OWNER TO meterline_jobs;
REVOKE ALL ON FUNCTION due_usage_thresholds(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION due_usage_thresholds(timestamptz) TO meterline_system;

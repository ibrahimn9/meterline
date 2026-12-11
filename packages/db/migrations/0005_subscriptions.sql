-- LLD 1 §3.4 Subscriptions

CREATE TYPE subscription_status AS ENUM ('pending', 'active', 'terminating', 'terminated');
CREATE TABLE subscriptions (
  id                    uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id             uuid NOT NULL,
  customer_id           uuid NOT NULL REFERENCES customers(id),
  plan_version_id       uuid NOT NULL REFERENCES plan_versions(id),
  status                subscription_status NOT NULL,
  started_at            timestamptz NOT NULL,
  anchor_day            smallint NOT NULL CHECK (anchor_day BETWEEN 1 AND 31),       -- BR-41
  current_period_start  timestamptz NOT NULL,
  current_period_end    timestamptz NOT NULL,
  terminate_at          timestamptz,
  terminated_at         timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  CHECK (current_period_end > current_period_start)
);
-- FR-SUB-02: at most one live subscription per customer
CREATE UNIQUE INDEX one_live_subscription ON subscriptions (customer_id)
  WHERE status IN ('pending', 'active', 'terminating');
CREATE INDEX due_closes ON subscriptions (current_period_end) WHERE status IN ('active', 'terminating');

SELECT enable_tenant_rls('subscriptions');
GRANT SELECT, INSERT, UPDATE ON subscriptions TO meterline_app;

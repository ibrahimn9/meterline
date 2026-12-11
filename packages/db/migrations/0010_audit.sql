-- LLD 1 §3.9 Audit and idempotency

CREATE TYPE actor_type AS ENUM ('user', 'api_key', 'system');
CREATE TABLE audit_log (                              -- FR-AUD-01/02; INSERT + SELECT grants only
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    uuid NOT NULL,
  actor_type   actor_type NOT NULL,
  actor_id     text NOT NULL,
  action       text NOT NULL,                         -- 'invoice.voided', 'api_key.revoked', …
  target_type  text NOT NULL,
  target_id    text NOT NULL,
  before       jsonb,
  after        jsonb,
  request_id   text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_by_target ON audit_log (tenant_id, target_type, target_id, created_at DESC);

CREATE TABLE idempotency_keys (                        -- Idempotency-Key header on management POSTs
  tenant_id       uuid NOT NULL,
  key             text NOT NULL CHECK (length(key) <= 255),
  request_hash    bytea NOT NULL,                     -- same key + different body → 422
  response_status smallint,
  response_body   jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),  -- pruned after 24 h (Stripe's window)
  PRIMARY KEY (tenant_id, key)
);

SELECT enable_tenant_rls('audit_log');
SELECT enable_tenant_rls('idempotency_keys');

GRANT SELECT, INSERT                 ON audit_log        TO meterline_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON idempotency_keys TO meterline_app;

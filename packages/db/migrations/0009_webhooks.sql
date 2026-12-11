-- LLD 1 §3.8 Notifications (webhooks)

CREATE TYPE endpoint_status AS ENUM ('enabled', 'disabled');
CREATE TABLE webhook_endpoints (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id        uuid NOT NULL,
  url              text NOT NULL CHECK (url ~ '^https://'),
  event_types      text[] NOT NULL,
  status           endpoint_status NOT NULL DEFAULT 'enabled',
  disabled_reason  text,                              -- e.g. '410 Gone received'
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE webhook_endpoint_secrets (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id    uuid NOT NULL,
  endpoint_id  uuid NOT NULL REFERENCES webhook_endpoints(id),
  secret_enc   bytea NOT NULL,                       -- AES-256-GCM with the app master key (needed in clear to sign)
  expires_at   timestamptz,                          -- set on the old secret during rotation
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE webhook_messages (                      -- one per business event; id → header webhook-id
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id   uuid NOT NULL,
  type        text NOT NULL,                         -- e.g. 'invoice.finalized'
  payload     jsonb NOT NULL,                        -- thin payload, < 20 KB
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TYPE delivery_status AS ENUM ('pending', 'retrying', 'delivered', 'dead_lettered', 'endpoint_disabled');
CREATE TABLE webhook_deliveries (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id        uuid NOT NULL,
  message_id       uuid NOT NULL REFERENCES webhook_messages(id),
  endpoint_id      uuid NOT NULL REFERENCES webhook_endpoints(id),
  status           delivery_status NOT NULL DEFAULT 'pending',
  attempt_count    smallint NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz,
  last_status_code smallint,
  UNIQUE (message_id, endpoint_id)
);
CREATE TABLE webhook_attempts (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id        uuid NOT NULL,
  delivery_id      uuid NOT NULL REFERENCES webhook_deliveries(id),
  attempted_at     timestamptz NOT NULL DEFAULT now(),
  duration_ms      integer,
  status_code      smallint,
  error            text,                             -- timeout, dns, blocked_by_proxy, tls…
  response_snippet varchar(1024)
);
CREATE INDEX webhook_deliveries_due ON webhook_deliveries (status, next_attempt_at);   -- LLD 1 §4

SELECT enable_tenant_rls(t) FROM unnest(ARRAY[
  'webhook_endpoints', 'webhook_endpoint_secrets', 'webhook_messages',
  'webhook_deliveries', 'webhook_attempts']::regclass[]) AS t;

GRANT SELECT, INSERT, UPDATE ON webhook_endpoints, webhook_endpoint_secrets, webhook_deliveries
  TO meterline_app;
-- Messages and attempts are logs: written once.
GRANT SELECT, INSERT ON webhook_messages, webhook_attempts TO meterline_app;

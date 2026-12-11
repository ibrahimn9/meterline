-- LLD 1 §3.7 Payments

CREATE TYPE payment_status AS ENUM ('pending', 'requires_action', 'succeeded', 'failed');
CREATE TABLE payment_attempts (
  id                        uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id                 uuid NOT NULL,
  invoice_id                uuid NOT NULL REFERENCES invoices(id),
  attempt_no                smallint NOT NULL,
  stripe_payment_intent_id  text UNIQUE,
  status                    payment_status NOT NULL DEFAULT 'pending',
  failure_code              text,
  manual                    boolean NOT NULL DEFAULT false,   -- FR-PAY-05 marked paid by admin
  note                      text,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),
  UNIQUE (invoice_id, attempt_no)
);
CREATE INDEX payment_attempts_by_invoice ON payment_attempts (invoice_id);   -- LLD 1 §4

CREATE TABLE stripe_event_inbox (                    -- system table (tenant resolved from metadata)
  stripe_event_id  text PRIMARY KEY,
  type             text NOT NULL,
  object_id        text NOT NULL,
  received_at      timestamptz NOT NULL DEFAULT now(),
  processed_at     timestamptz,
  payload          jsonb NOT NULL
);

SELECT enable_tenant_rls('payment_attempts');
GRANT SELECT, INSERT, UPDATE ON payment_attempts, stripe_event_inbox TO meterline_app;

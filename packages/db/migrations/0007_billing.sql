-- LLD 1 §3.6 Billing

CREATE TYPE invoice_status AS ENUM ('draft', 'finalized', 'payment_failed', 'paid', 'voided');
CREATE TABLE invoices (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id        uuid NOT NULL,
  customer_id      uuid NOT NULL REFERENCES customers(id),
  subscription_id  uuid NOT NULL REFERENCES subscriptions(id),
  number           text,                                        -- set at finalization (BR-54)
  status           invoice_status NOT NULL DEFAULT 'draft',
  period_start     timestamptz NOT NULL,
  period_end       timestamptz NOT NULL,
  currency         char(3) NOT NULL DEFAULT 'EUR',
  subtotal_cents   bigint NOT NULL DEFAULT 0,
  total_cents      bigint NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
  credited_cents   bigint NOT NULL DEFAULT 0 CHECK (credited_cents BETWEEN 0 AND total_cents), -- BR-55
  plan_version_id  uuid NOT NULL REFERENCES plan_versions(id),
  finalized_at     timestamptz,
  paid_at          timestamptz,
  voided_at        timestamptz,
  void_reason      text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (subscription_id, period_start),                       -- BR-51 / FR-INV-04
  UNIQUE (tenant_id, number)
);

CREATE TYPE invoice_line_kind AS ENUM ('base_fee', 'usage', 'adjustment');
CREATE TABLE invoice_lines (
  id                   uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id            uuid NOT NULL,
  invoice_id           uuid NOT NULL REFERENCES invoices(id),
  position             smallint NOT NULL,
  kind                 invoice_line_kind NOT NULL,
  description          text NOT NULL,
  charge_id            uuid REFERENCES charges(id),
  metric_version_id    uuid REFERENCES metric_versions(id),
  quantity             numeric(38,12),                 -- raw aggregate
  free_units           numeric(38,12),
  billable_quantity    numeric(38,12),
  amount_exact         numeric(38,12) NOT NULL,        -- before rounding
  amount_cents         bigint NOT NULL,                -- after BR-03 rounding
  breakdown            jsonb NOT NULL DEFAULT '[]',    -- per-tier rows for the UI (FR-UI-04)
  adjusts_period_start timestamptz,                    -- adjustment lines only (BR-53)
  adjusts_invoice_id   uuid REFERENCES invoices(id),
  UNIQUE (invoice_id, position)
);

-- BR-53: cumulative billed quantity per subscription/period/charge, append-only.
CREATE TABLE usage_snapshots (
  tenant_id        uuid NOT NULL,
  subscription_id  uuid NOT NULL,
  period_start     timestamptz NOT NULL,
  charge_id        uuid NOT NULL,
  seq              smallint NOT NULL,                  -- 1 = original invoice, 2+ = adjustments
  billed_quantity  numeric(38,12) NOT NULL,
  invoice_line_id  uuid NOT NULL REFERENCES invoice_lines(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (subscription_id, period_start, charge_id, seq)
);

CREATE TABLE invoice_number_counters (               -- gapless numbering (research §2)
  tenant_id  uuid NOT NULL,
  year       smallint NOT NULL,
  last_value integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, year)
);

CREATE TABLE credit_notes (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id     uuid NOT NULL,
  invoice_id    uuid NOT NULL REFERENCES invoices(id),
  number        text NOT NULL,                       -- <PREFIX>-CN-<YYYY>-<NNNNNN>
  amount_cents  bigint NOT NULL CHECK (amount_cents > 0),
  reason        text NOT NULL,
  created_by    uuid REFERENCES admin_users(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, number)
);

-- Immutability trigger for invoices
CREATE FUNCTION invoices_guard() RETURNS trigger AS $$
BEGIN
  IF OLD.status = 'draft' THEN RETURN NEW; END IF;
  -- Finalized invoices: only lifecycle columns may change, along allowed transitions.
  IF (NEW.total_cents, NEW.subtotal_cents, NEW.number, NEW.period_start, NEW.period_end,
      NEW.customer_id, NEW.plan_version_id)
     IS DISTINCT FROM
     (OLD.total_cents, OLD.subtotal_cents, OLD.number, OLD.period_start, OLD.period_end,
      OLD.customer_id, OLD.plan_version_id) THEN
    RAISE EXCEPTION 'invoice % is finalized and immutable', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF NOT (OLD.status, NEW.status) IN (
      ('finalized','finalized'), ('finalized','paid'), ('finalized','payment_failed'),
      ('finalized','voided'), ('payment_failed','payment_failed'), ('payment_failed','paid'),
      ('payment_failed','voided'), ('paid','paid'), ('voided','voided')) THEN
    RAISE EXCEPTION 'illegal invoice transition % → %', OLD.status, NEW.status;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER invoices_guard BEFORE UPDATE ON invoices FOR EACH ROW EXECUTE FUNCTION invoices_guard();

-- invoice_lines: INSERT allowed only while the parent invoice is draft (trigger); no UPDATE/DELETE grants.
-- FOR SHARE makes a concurrent finalization wait for this insert's transaction (and vice versa).
CREATE FUNCTION invoice_lines_draft_only() RETURNS trigger AS $$
DECLARE
  parent_status invoice_status;
BEGIN
  SELECT status INTO parent_status FROM invoices WHERE id = NEW.invoice_id FOR SHARE;
  IF parent_status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'invoice % is not a draft; lines cannot be added', NEW.invoice_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER invoice_lines_draft_only BEFORE INSERT ON invoice_lines
  FOR EACH ROW EXECUTE FUNCTION invoice_lines_draft_only();

-- LLD 1 §4
CREATE INDEX invoices_by_customer ON invoices (tenant_id, customer_id, period_start DESC);
CREATE INDEX invoices_by_status   ON invoices (tenant_id, status, created_at DESC);

SELECT enable_tenant_rls(t) FROM unnest(ARRAY[
  'invoices', 'invoice_lines', 'usage_snapshots', 'invoice_number_counters', 'credit_notes'
]::regclass[]) AS t;

-- invoices, credit_notes: no DELETE grant. Credit notes have no lifecycle columns, so no UPDATE either.
GRANT SELECT, INSERT, UPDATE ON invoices, invoice_number_counters TO meterline_app;
GRANT SELECT, INSERT         ON invoice_lines, usage_snapshots, credit_notes TO meterline_app;

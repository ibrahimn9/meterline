-- ADR-028, FR-WAL-01/02, BR-60..62 (v1.1): prepaid credits as an append-only double-entry ledger.
-- Entries are signed (debit > 0, credit < 0); a lot's remaining credit is -sum of its `wallet`
-- entries. No balance is stored anywhere.

ALTER TYPE invoice_line_kind ADD VALUE 'wallet_credit';

CREATE TYPE wallet_transaction_kind AS ENUM ('top_up', 'consumption', 'reversal', 'expiry');
CREATE TYPE wallet_account AS ENUM ('wallet', 'grants', 'invoices', 'expired');

CREATE TABLE wallet_transactions (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  customer_id uuid NOT NULL,
  kind        wallet_transaction_kind NOT NULL,
  invoice_id  uuid,                                   -- consumption and reversal only
  reason      text CHECK (length(reason) BETWEEN 1 AND 500),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id),
  FOREIGN KEY (tenant_id, invoice_id) REFERENCES invoices (tenant_id, id),
  CHECK ((kind IN ('consumption', 'reversal')) = (invoice_id IS NOT NULL)),
  CHECK (kind <> 'top_up' OR reason IS NOT NULL)
);
CREATE INDEX wallet_transactions_customer ON wallet_transactions (tenant_id, customer_id, id DESC);
-- One consumption per invoice (the close writes it once) and one reversal (the void).
CREATE UNIQUE INDEX wallet_consumption_per_invoice ON wallet_transactions (invoice_id)
  WHERE kind = 'consumption';
CREATE UNIQUE INDEX wallet_reversal_per_invoice ON wallet_transactions (invoice_id)
  WHERE kind = 'reversal';

CREATE TABLE wallet_lots (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id     uuid NOT NULL,
  customer_id   uuid NOT NULL,
  top_up_id     uuid NOT NULL UNIQUE,
  granted_cents bigint NOT NULL CHECK (granted_cents > 0),
  expires_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES customers (tenant_id, id),
  FOREIGN KEY (tenant_id, top_up_id) REFERENCES wallet_transactions (tenant_id, id)
);
CREATE INDEX wallet_lots_customer ON wallet_lots (tenant_id, customer_id, created_at, id);
CREATE INDEX wallet_lots_expiry ON wallet_lots (expires_at) WHERE expires_at IS NOT NULL;

CREATE TABLE wallet_entries (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id      uuid NOT NULL,
  transaction_id uuid NOT NULL,
  lot_id         uuid NOT NULL,
  account        wallet_account NOT NULL,
  amount_cents   bigint NOT NULL CHECK (amount_cents <> 0),
  FOREIGN KEY (tenant_id, transaction_id) REFERENCES wallet_transactions (tenant_id, id),
  FOREIGN KEY (tenant_id, lot_id) REFERENCES wallet_lots (tenant_id, id)
);
CREATE INDEX wallet_entries_transaction ON wallet_entries (transaction_id);
CREATE INDEX wallet_entries_lot ON wallet_entries (lot_id) WHERE account = 'wallet';

-- BR-60 / BR-61, checked at commit: every transaction balances, and no lot holds less than 0 or
-- more than it was granted. The application never breaks these; the database proves it.
CREATE FUNCTION wallet_entries_check() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  unbalanced bigint;
  remaining  bigint;
  granted    bigint;
BEGIN
  SELECT sum(amount_cents) INTO unbalanced FROM wallet_entries
   WHERE transaction_id = NEW.transaction_id;
  IF unbalanced <> 0 THEN
    RAISE EXCEPTION 'wallet transaction % does not balance (%)', NEW.transaction_id, unbalanced
      USING ERRCODE = '23514';
  END IF;
  SELECT -coalesce(sum(e.amount_cents) FILTER (WHERE e.account = 'wallet'), 0), l.granted_cents
    INTO remaining, granted
    FROM wallet_lots l LEFT JOIN wallet_entries e ON e.lot_id = l.id
   WHERE l.id = NEW.lot_id
   GROUP BY l.granted_cents;
  IF remaining < 0 OR remaining > granted THEN
    RAISE EXCEPTION 'wallet lot % would hold % of % cents', NEW.lot_id, remaining, granted
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER wallet_entries_check AFTER INSERT ON wallet_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION wallet_entries_check();

SELECT enable_tenant_rls('wallet_transactions');
SELECT enable_tenant_rls('wallet_lots');
SELECT enable_tenant_rls('wallet_entries');
-- Append-only (BR-60): no UPDATE or DELETE for the application.
GRANT SELECT, INSERT ON wallet_transactions, wallet_lots, wallet_entries TO meterline_app;

-- ADR-020 pattern: the expiry cron lists lots across tenants through a SECURITY DEFINER function.
GRANT SELECT ON wallet_lots, wallet_entries TO meterline_jobs;
CREATE POLICY meterline_jobs ON wallet_lots FOR SELECT TO meterline_jobs USING (true);
CREATE POLICY meterline_jobs ON wallet_entries FOR SELECT TO meterline_jobs USING (true);

-- BR-62: lots past their expiry that still hold credit.
CREATE FUNCTION due_wallet_expiries(p_now timestamptz)
RETURNS TABLE (tenant_id uuid, customer_id uuid, lot_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT l.tenant_id, l.customer_id, l.id
  FROM public.wallet_lots l
  WHERE l.expires_at <= p_now
    AND (SELECT coalesce(sum(e.amount_cents), 0) FROM public.wallet_entries e
          WHERE e.lot_id = l.id AND e.account = 'wallet') < 0
  ORDER BY l.expires_at, l.id
$$;

ALTER FUNCTION due_wallet_expiries(timestamptz) OWNER TO meterline_jobs;
REVOKE ALL ON FUNCTION due_wallet_expiries(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION due_wallet_expiries(timestamptz) TO meterline_system;

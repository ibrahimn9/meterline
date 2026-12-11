-- LLD 1 §3.5 Metering (registry and watermarks)

-- ADR-003 layer 2. txn_key = first 16 bytes of SHA-256(transaction_id) as uuid.
CREATE TABLE event_registry (
  tenant_id         uuid NOT NULL,
  txn_key           uuid NOT NULL,
  customer_id       uuid NOT NULL,
  event_ts          timestamptz NOT NULL,
  first_seen_at     timestamptz NOT NULL DEFAULT now(),
  duplicate_count   integer NOT NULL DEFAULT 0,
  last_duplicate_at timestamptz,
  PRIMARY KEY (tenant_id, txn_key)
) PARTITION BY HASH (tenant_id, txn_key);

-- 16 partitions: event_registry_p00 … event_registry_p15
DO $$
BEGIN
  FOR i IN 0..15 LOOP
    EXECUTE format(
      'CREATE TABLE event_registry_p%s PARTITION OF event_registry FOR VALUES WITH (MODULUS 16, REMAINDER %s)',
      lpad(i::text, 2, '0'), i);
  END LOOP;
END $$;

-- RLS enabled like every tenant table; the sink sets app.tenant_id per tenant group in a batch.
-- The app is granted the parent only, so the policy cannot be bypassed through a partition.
SELECT enable_tenant_rls('event_registry');
-- UPDATE is needed by the insert-or-count upsert (ON CONFLICT DO UPDATE).
GRANT SELECT, INSERT, UPDATE ON event_registry TO meterline_app;

-- Not tenant-scoped; written by the sink only, inside the same transaction as the registry insert,
-- so committed_offset never runs ahead of what is stored. Used by the close barrier (LLD 3 §4).
CREATE TABLE sink_watermarks (
  topic             text NOT NULL,
  partition         integer NOT NULL,
  committed_offset  bigint NOT NULL,               -- next offset to read; everything below is stored
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (topic, partition)
);
GRANT SELECT, INSERT, UPDATE ON sink_watermarks TO meterline_app;

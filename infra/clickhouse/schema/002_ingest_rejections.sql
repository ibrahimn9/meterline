-- LLD 2 §2. Rejected events (ingest and sink stages), kept 30 days for the dashboard (FR-UI-06).
CREATE TABLE IF NOT EXISTS ingest_rejections
(
    tenant_id      UUID,
    rejected_at    DateTime64(3, 'UTC'),
    stage          Enum8('ingest' = 1, 'sink' = 2),
    reason         LowCardinality(String),   -- unknown_customer, invalid_timestamp, invalid_schema,
                                             -- payload_too_large, (sink) invalid_envelope
    transaction_id String,
    sample         String                    -- first 512 bytes of the offending event, for debugging
)
ENGINE = MergeTree
PARTITION BY toYYYYMMDD(rejected_at)
ORDER BY (tenant_id, rejected_at)
TTL toDateTime(rejected_at) + INTERVAL 30 DAY;

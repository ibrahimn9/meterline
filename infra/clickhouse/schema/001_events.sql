-- LLD 2 §1. Raw usage events: the billing source of truth (ADR-002). Written by the sink only.
CREATE TABLE IF NOT EXISTS events
(
    tenant_id        UUID,
    customer_id      UUID,                               -- internal id, resolved by ingest
    code             LowCardinality(String),             -- event code = metric code
    timestamp        DateTime64(3, 'UTC') CODEC(Delta, ZSTD(1)),
    transaction_id   String,
    properties       String CODEC(ZSTD(3)),              -- raw JSON object, ≤ 8 KB
    received_at      DateTime64(3, 'UTC') CODEC(Delta, ZSTD(1)),   -- when ingest accepted it
    ingested_at      DateTime64(3, 'UTC') DEFAULT now64(3),        -- when the sink wrote it
    source_partition UInt16,
    source_offset    UInt64
)
ENGINE = ReplacingMergeTree
PARTITION BY toYYYYMM(timestamp)
ORDER BY (tenant_id, customer_id, code, timestamp, transaction_id)
SETTINGS non_replicated_deduplication_window = 1000;   -- enables insert-token dedup (ADR-003 layer 3)

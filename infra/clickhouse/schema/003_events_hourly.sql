-- LLD 2 §1.1 (ADR-026). Stored events per tenant and hour of `received_at`, for the ingestion
-- overview (FR-UI-06): the dashboard reads 24 or 168 rows instead of the tenant's raw events.
-- Every statement can run again: the runner (`pnpm db:migrate`) applies this file once, and a
-- fresh volume's init script applies it too.
CREATE TABLE IF NOT EXISTS events_hourly
(
    tenant_id  UUID,
    hour_start DateTime('UTC'),
    events     UInt64
)
ENGINE = SummingMergeTree
ORDER BY (tenant_id, hour_start)
SETTINGS non_replicated_deduplication_window = 1000;

-- Fed by every block inserted into `events`. ClickHouse still pushes a block that the insert
-- token deduplicated in `events` (ADR-003 layer 3) through the view; the dedup window above drops
-- it here, by a token derived from the source insert's, so a retried sink batch counts once.
CREATE MATERIALIZED VIEW IF NOT EXISTS events_hourly_mv TO events_hourly AS
SELECT tenant_id, toStartOfHour(received_at) AS hour_start, count() AS events
FROM events
GROUP BY tenant_id, hour_start;

-- Backfill of the events stored before the view existed. Run with the sink stopped (migrations
-- run before the services start): a block inserted between these two statements would be
-- counted by both the view and the backfill.
TRUNCATE TABLE events_hourly;

INSERT INTO events_hourly
SELECT tenant_id, toStartOfHour(received_at) AS hour_start, count() AS events
FROM events
GROUP BY tenant_id, hour_start;

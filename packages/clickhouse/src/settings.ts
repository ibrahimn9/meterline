import type { ClickHouseSettings } from '@clickhouse/client';

/**
 * Settings of the sink's `INSERT INTO events` (LLD 2 §3, ADR-003 layer 3). The token is
 * `topic:partition:firstOffset-lastOffset`, so a retried batch is dropped by ClickHouse.
 * `deduplicate_insert` supersedes `insert_deduplicate` in ClickHouse 26 (system.settings) but is
 * not in the client's typings yet; the object is built first so the extra key is allowed.
 */
export function sinkInsertSettings(token: string): ClickHouseSettings {
  const settings = {
    async_insert: 0,
    deduplicate_insert: 'enable',
    insert_deduplication_token: token,
  } as const;
  return settings;
}

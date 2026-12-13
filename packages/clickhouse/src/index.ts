import { createClient } from '@clickhouse/client';
import type { ClickHouseClient, ClickHouseSettings } from '@clickhouse/client';

export type { ClickHouseClient, ClickHouseSettings };

export interface ClickHouseOptions {
  url: string;
  username: string;
  password: string;
  database: string;
}

/**
 * The one place that opens a ClickHouse connection (tech spec §2).
 *
 * - Inserts are synchronous by default: async inserts are on by default since 26.2, and the sink
 *   must know an insert is durable before it commits the registry and the offset (LLD 2 §3).
 * - Decimals and 64-bit integers come back as JSON strings. ClickHouse 26.8 writes them as bare
 *   JSON numbers by default, which JSON.parse turns into floats: a usage quantity must never pass
 *   through a JavaScript number (ADR-004, NFR-COR-05).
 */
export function createClickHouseClient(options: ClickHouseOptions): ClickHouseClient {
  return createClient({
    url: options.url,
    username: options.username,
    password: options.password,
    database: options.database,
    clickhouse_settings: {
      async_insert: 0,
      output_format_json_quote_decimals: 1,
      output_format_json_quote_64bit_integers: 1,
    },
  });
}

export { sinkInsertSettings } from './settings.ts';
export { ClickHouseMigrationChangedError, migrateClickHouse } from './migrate.ts';
export type { ClickHouseMigrateResult } from './migrate.ts';
export {
  DATETIME64_MAX_MS,
  DATETIME64_MIN_MS,
  dateTime64,
  insertEvents,
  insertRejections,
} from './inserts.ts';
export type { EventRow, RejectionRow } from './inserts.ts';
export {
  BREAKDOWN_GROUPS,
  compileAggregate,
  compileBreakdown,
  compileBreakdownRest,
  compileDaily,
  compileEventLookup,
  compileLineEvents,
  compilePreviewAggregate,
  compilePreviewSample,
  findEvent,
  InvalidMetricDefinitionError,
  queryAggregate,
  queryBreakdown,
  queryDaily,
  queryLineEvents,
  queryPreview,
  PREVIEW_SAMPLE_SIZE,
} from './usage.ts';
export type {
  Aggregation,
  BreakdownGroup,
  CompiledQuery,
  DailyUsage,
  DecimalString,
  EventKey,
  EventPage,
  LineEvent,
  MetricDefinition,
  MetricFilter,
  MetricPreview,
  PreviewSampleEvent,
  PreviewScope,
  StoredEvent,
  UsageAggregate,
  UsageBreakdown,
  UsageScope,
} from './usage.ts';
export { compileRejectionLookup, findRejections, REJECTION_LOOKUP_LIMIT } from './rejections.ts';
export type { StoredRejection } from './rejections.ts';
export {
  compileAcceptedHourly,
  compileRecentRejections,
  compileRejectionsHourly,
  queryAcceptedHourly,
  queryRecentRejections,
  queryRejectionsHourly,
} from './ingestion.ts';
export type { HourlyCount, HourlyRejections, HourWindow, RecentRejection } from './ingestion.ts';

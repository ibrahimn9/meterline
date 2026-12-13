/** The sink metrics of LLD 3 §6 (NFR-OBS-01), plus the watermark age that NFR-OBS-03 alerts on. */
import { Counter, Gauge, Histogram, LATENCY_BUCKETS } from '@meterline/observability';
import type { Registry } from '@meterline/observability';

import type { BatchOutcome } from './event-sink.ts';

export interface EventSinkMetrics {
  /** One stored batch of one partition: its size in messages and what became of them. */
  batch(partition: number, messages: number, outcome: BatchOutcome): void;
  clickhouseInsert(seconds: number): void;
  registryInsert(seconds: number): void;
}

export interface PartitionLag {
  partition: number;
  /** Broker end offset minus the sink watermark: messages not stored yet. */
  messages: bigint;
  /**
   * Seconds the watermark of a partition that is behind has not moved; 0 when caught up; null
   * when the sink has never written the partition, so the age is unknown.
   */
  ageSeconds: number | null;
}

const BATCH_BUCKETS = [1, 10, 50, 100, 250, 500, 1000, 2500, 5000];
/** One lag reading serves every gauge of the same scrape. */
const LAG_READING_TTL_MS = 1000;

export function createSinkMetrics(
  registry: Registry,
  readLag: () => Promise<PartitionLag[]>,
  onLagError: (error: unknown) => void,
): EventSinkMetrics {
  const batchEvents = new Histogram({
    name: 'sink_batch_events',
    help: 'Messages per stored batch, by partition.',
    labelNames: ['partition'],
    buckets: BATCH_BUCKETS,
    registers: [registry],
  });
  const events = new Counter({
    name: 'sink_events_total',
    help: 'Messages handled by the sink, by outcome (stored, duplicate, invalid).',
    labelNames: ['outcome'],
    registers: [registry],
  });
  const clickhouse = new Histogram({
    name: 'sink_clickhouse_insert_seconds',
    help: 'Duration of the synchronous ClickHouse insert of a batch.',
    buckets: LATENCY_BUCKETS,
    registers: [registry],
  });
  const registryInsert = new Histogram({
    name: 'sink_registry_insert_seconds',
    help: 'Duration of the registry inserts of a batch, all tenants.',
    buckets: LATENCY_BUCKETS,
    registers: [registry],
  });

  // The lag is read from the broker and PostgreSQL at scrape time, so it is the same in every
  // sink process; dashboards take the max over instances.
  let reading: { at: number; lag: Promise<PartitionLag[] | null> } | undefined;
  const lag = (): Promise<PartitionLag[] | null> => {
    const now = performance.now();
    if (!reading || now - reading.at > LAG_READING_TTL_MS) {
      reading = {
        at: now,
        lag: readLag().catch((error: unknown) => {
          onLagError(error);
          return null;
        }),
      };
    }
    return reading.lag;
  };
  const lagMessages: Gauge<'partition'> = new Gauge({
    name: 'sink_consumer_lag_messages',
    help: 'Messages appended to a partition and not stored yet (end offset minus watermark).',
    labelNames: ['partition'],
    registers: [registry],
    async collect() {
      const partitions = await lag();
      lagMessages.reset();
      for (const p of partitions ?? []) {
        lagMessages.set({ partition: String(p.partition) }, Number(p.messages));
      }
    },
  });
  const lagAge: Gauge<'partition'> = new Gauge({
    name: 'sink_watermark_age_seconds',
    help: 'Seconds since the watermark of a partition that is behind last moved; 0 when caught up.',
    labelNames: ['partition'],
    registers: [registry],
    async collect() {
      const partitions = await lag();
      lagAge.reset();
      for (const p of partitions ?? []) {
        if (p.ageSeconds !== null) lagAge.set({ partition: String(p.partition) }, p.ageSeconds);
      }
    },
  });

  return {
    batch(partition, messages, outcome) {
      batchEvents.observe({ partition: String(partition) }, messages);
      events.inc({ outcome: 'stored' }, outcome.stored);
      events.inc({ outcome: 'duplicate' }, outcome.duplicates);
      events.inc({ outcome: 'invalid' }, outcome.invalid);
    },
    clickhouseInsert(seconds) {
      clickhouse.observe(seconds);
    },
    registryInsert(seconds) {
      registryInsert.observe(seconds);
    },
  };
}

/**
 * Lag per partition from the broker's end offsets and the sink watermarks with their age (the
 * inputs of the close barrier, LLD 3 §4). End offsets are read first, as the barrier does.
 */
export function partitionLag(
  targets: ReadonlyMap<number, bigint>,
  progress: ReadonlyMap<number, { committedOffset: bigint; idleSeconds: number }>,
): PartitionLag[] {
  return [...targets]
    .sort(([a], [b]) => a - b)
    .map(([partition, end]) => {
      const stored = progress.get(partition);
      const messages = end - (stored?.committedOffset ?? 0n);
      return {
        partition,
        messages: messages > 0n ? messages : 0n,
        ageSeconds: messages > 0n ? (stored?.idleSeconds ?? null) : 0,
      };
    });
}

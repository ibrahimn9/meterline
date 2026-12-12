import { KafkaJS } from '@confluentinc/kafka-javascript';
import type { Logger } from '@meterline/observability';

import { kafkaLogger } from './logging.ts';

export interface OffsetReader {
  /** End offset (the next offset to be written) of every partition of `topic`. */
  endOffsets(topic: string): Promise<Map<number, bigint>>;
  /** Readiness: rejects unless the broker answers a metadata request for `topic`. */
  ping(topic: string, timeoutMs?: number): Promise<void>;
  disconnect(): Promise<void>;
}

export interface OffsetReaderOptions {
  /** Comma-separated host:port list (REDPANDA_BROKERS). */
  brokers: string;
  clientId: string;
  logger: Logger;
}

/**
 * Reads broker end offsets for the LLD 3 §4 barrier and the event lookup (ADR-019). Only
 * fetchTopicOffsets and metadata: the admin client's fetchOffsets (consumer-group offsets) can
 * crash the process on a coordinator error with librdkafka 2.x, so it is never used here.
 */
export async function connectOffsetReader({
  brokers,
  clientId,
  logger,
}: OffsetReaderOptions): Promise<OffsetReader> {
  const admin = new KafkaJS.Kafka({}).admin({
    'bootstrap.servers': brokers,
    'client.id': clientId,
    kafkaJS: { logger: kafkaLogger(logger) },
  });
  await admin.connect();
  return {
    async endOffsets(topic) {
      const offsets = await admin.fetchTopicOffsets(topic);
      return new Map(offsets.map((p) => [p.partition, BigInt(p.high)]));
    },
    async ping(topic, timeoutMs = 2000) {
      await admin.fetchTopicMetadata({ topics: [topic], timeout: timeoutMs });
    },
    async disconnect() {
      await admin.disconnect();
    },
  };
}

/**
 * LLD 3 §4: the partitions whose sink watermark (next offset to store) is below the target end
 * offset. A partition the sink has never written counts as watermark 0. Empty means caught up:
 * every event appended below the targets is stored.
 */
export function partitionsBehind(
  watermarks: ReadonlyMap<number, bigint>,
  targets: ReadonlyMap<number, bigint>,
): number[] {
  return [...targets]
    .filter(([partition, target]) => (watermarks.get(partition) ?? 0n) < target)
    .map(([partition]) => partition)
    .sort((a, b) => a - b);
}

import { KafkaJS } from '@confluentinc/kafka-javascript';
import type { Logger } from '@meterline/observability';

import { kafkaLogger } from './logging.ts';

export interface LogRecord {
  offset: bigint;
  key: Buffer | null;
  value: Buffer | null;
}

/** Consecutive records of one partition, in offset order. */
export interface PartitionBatch {
  topic: string;
  partition: number;
  records: LogRecord[];
  firstOffset: bigint;
  lastOffset: bigint;
}

export interface BatchConsumerOptions {
  brokers: string;
  clientId: string;
  groupId: string;
  topic: string;
  logger: Logger;
  /** LLD 3 §3.1: up to 5,000 messages per batch. */
  maxBatchSize?: number;
  /** LLD 3 §3.1: wait at most 250 ms for a batch to fill. */
  maxWaitMs?: number;
  /**
   * Called once per batch. When it resolves, lastOffset + 1 is committed for the partition. When it
   * throws, nothing is committed and the same records are delivered again from firstOffset, so the
   * caller can roll back and retry (LLD 3 §3.1); back-off is the caller's job.
   */
  handle(batch: PartitionBatch): Promise<void>;
}

export interface BatchConsumer {
  stop(): Promise<void>;
}

export async function startBatchConsumer(options: BatchConsumerOptions): Promise<BatchConsumer> {
  const consumer = new KafkaJS.Kafka({}).consumer({
    'bootstrap.servers': options.brokers,
    'client.id': options.clientId,
    'fetch.wait.max.ms': options.maxWaitMs ?? 250,
    'js.consumer.max.batch.size': options.maxBatchSize ?? 5000,
    // librdkafka waits 45 s by default before a crashed member's partitions move. Heartbeats run on
    // a background thread, so a long batch does not count against this (max.poll.interval.ms does).
    'session.timeout.ms': 10_000,
    'heartbeat.interval.ms': 3000,
    kafkaJS: {
      groupId: options.groupId,
      // Offsets are committed only after a batch is stored; never by a timer.
      autoCommit: false,
      // A group with no committed offset starts at the oldest retained event, never skips any.
      fromBeginning: true,
      logger: kafkaLogger(options.logger),
    },
  });
  await consumer.connect();
  await consumer.subscribe({ topics: [options.topic] });
  await consumer.run({
    eachBatchAutoResolve: false,
    eachBatch: async (payload) => {
      const { batch } = payload;
      const first = batch.messages[0];
      const last = batch.messages.at(-1);
      if (!first || !last) return;
      await options.handle({
        topic: batch.topic,
        partition: batch.partition,
        records: batch.messages.map((m) => ({
          offset: BigInt(m.offset),
          key: m.key,
          value: m.value,
        })),
        firstOffset: BigInt(first.offset),
        lastOffset: BigInt(last.offset),
      });
      payload.resolveOffset(last.offset);
      await consumer.commitOffsets([
        {
          topic: batch.topic,
          partition: batch.partition,
          offset: String(BigInt(last.offset) + 1n),
        },
      ]);
    },
  });
  return {
    async stop() {
      await consumer.disconnect();
    },
  };
}

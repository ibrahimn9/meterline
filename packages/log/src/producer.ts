import { KafkaJS } from '@confluentinc/kafka-javascript';
import type { Logger } from '@meterline/observability';

import { kafkaLogger } from './logging.ts';

/**
 * LLD 3 §2.4. `send` resolves only when the broker has acknowledged every message on all in-sync
 * replicas, which is what makes 202 mean "durably in the log" (FR-ING-07).
 */
export const PRODUCER_SETTINGS = {
  acks: -1,
  'enable.idempotence': true,
  'linger.ms': 5,
  'compression.type': 'lz4',
  'message.timeout.ms': 5000,
  // Kafka's Java default; librdkafka's own default (consistent_random, CRC32) maps keys differently.
  partitioner: 'murmur2_random',
} as const;

export interface LogMessage {
  key: string;
  value: Buffer;
  headers?: Record<string, string>;
}

export interface LogProducer {
  /** Rejects if any message is not acknowledged within message.timeout.ms; the caller answers 503. */
  send(topic: string, messages: LogMessage[]): Promise<void>;
  /** Readiness (tech spec §5): rejects unless the broker answers a metadata request for `topic`. */
  ping(topic: string, timeoutMs?: number): Promise<void>;
  disconnect(): Promise<void>;
}

export interface ProducerOptions {
  /** Comma-separated host:port list (REDPANDA_BROKERS). */
  brokers: string;
  clientId: string;
  logger: Logger;
}

/**
 * Connects and fetches metadata. With no reachable broker this keeps retrying for a few minutes
 * before it rejects, so readiness stays false meanwhile; a broker lost after connecting is
 * reported by `send` within message.timeout.ms.
 */
export async function connectProducer({
  brokers,
  clientId,
  logger,
}: ProducerOptions): Promise<LogProducer> {
  const producer = new KafkaJS.Kafka({}).producer({
    // These settings are applied after the kafkaJS block's defaults, so they win.
    'bootstrap.servers': brokers,
    'client.id': clientId,
    ...PRODUCER_SETTINGS,
    kafkaJS: { logger: kafkaLogger(logger) },
  });
  await producer.connect();
  // Shares the producer's connection; connected on first use.
  const admin = producer.dependentAdmin();
  let adminConnected: Promise<void> | undefined;
  return {
    async send(topic, messages) {
      await producer.send({ topic, messages });
    },
    async ping(topic, timeoutMs = 2000) {
      adminConnected ??= admin.connect();
      await adminConnected;
      await admin.fetchTopicMetadata({ topics: [topic], timeout: timeoutMs });
    },
    async disconnect() {
      if (adminConnected) await admin.disconnect();
      await producer.disconnect();
    },
  };
}

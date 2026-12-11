import { randomUUID } from 'node:crypto';

import { KafkaJS } from '@confluentinc/kafka-javascript';
import type { EnvelopeV1 } from '@meterline/contracts';
import { encodeEnvelope } from '@meterline/log';
import type { PartitionBatch } from '@meterline/log';
import { brokers } from '@meterline/log/testing';

// Provided by the db, clickhouse and log global setups of the integration run.
declare module 'vitest' {
  export interface ProvidedContext {
    pgAdminUrl: string;
    clickhouse: { url: string; username: string; password: string };
    redpanda: { brokers: string };
  }
}

export function envelope(
  tenantId: string,
  customerId: string,
  txn: string,
  minute = 0,
): EnvelopeV1 {
  return {
    v: 1,
    tenant_id: tenantId,
    customer_id: customerId,
    code: 'tokens',
    ts: Date.UTC(2026, 11, 1, 10, minute),
    txn,
    props: `{"tokens":${String(minute + 1)}}`,
    received_at: Date.UTC(2026, 11, 1, 10, minute, 1),
  };
}

/** A batch as the consumer delivers it: consecutive offsets from `firstOffset`. */
export function batchOf(
  topic: string,
  partition: number,
  firstOffset: bigint,
  values: (EnvelopeV1 | Buffer | null)[],
): PartitionBatch {
  const records = values.map((value, i) => ({
    offset: firstOffset + BigInt(i),
    key: Buffer.from('k'),
    value: value === null || Buffer.isBuffer(value) ? value : encodeEnvelope(value),
  }));
  return {
    topic,
    partition,
    records,
    firstOffset,
    lastOffset: firstOffset + BigInt(values.length - 1),
  };
}

export async function createTopics(partitions: Record<string, number>): Promise<void> {
  const admin = new KafkaJS.Kafka({}).admin({ 'bootstrap.servers': brokers() });
  await admin.connect();
  try {
    await admin.createTopics({
      topics: Object.entries(partitions).map(([topic, numPartitions]) => ({
        topic,
        numPartitions,
      })),
    });
  } finally {
    await admin.disconnect();
  }
}

/** High watermark (next offset) of every partition of `topic`. */
export async function endOffsets(topic: string): Promise<Map<number, bigint>> {
  const admin = new KafkaJS.Kafka({}).admin({ 'bootstrap.servers': brokers() });
  await admin.connect();
  try {
    const offsets = await admin.fetchTopicOffsets(topic);
    return new Map(offsets.map((p) => [p.partition, BigInt(p.high)]));
  } finally {
    await admin.disconnect();
  }
}

export interface ReadMessage {
  key: string;
  value: Buffer | null;
  headers: Record<string, string>;
}

/** Every message of `topic`, headers included, read by a fresh group until `count` arrived. */
export async function readAll(topic: string, count: number): Promise<ReadMessage[]> {
  const messages: ReadMessage[] = [];
  const consumer = new KafkaJS.Kafka({}).consumer({
    'bootstrap.servers': brokers(),
    kafkaJS: {
      groupId: `test.${randomUUID()}`,
      fromBeginning: true,
      logLevel: KafkaJS.logLevel.NOTHING,
    },
  });
  await consumer.connect();
  try {
    await consumer.subscribe({ topics: [topic] });
    await consumer.run({
      eachMessage: ({ message }) => {
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(message.headers ?? {})) {
          headers[name] = String(Array.isArray(value) ? value[0] : value);
        }
        messages.push({ key: message.key?.toString() ?? '', value: message.value, headers });
        return Promise.resolve();
      },
    });
    const deadline = Date.now() + 20_000;
    while (messages.length < count) {
      if (Date.now() > deadline) throw new Error(`timed out reading ${topic}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return messages;
  } finally {
    await consumer.disconnect();
  }
}

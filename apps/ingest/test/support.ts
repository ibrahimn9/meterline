import { randomUUID } from 'node:crypto';

import { KafkaJS } from '@confluentinc/kafka-javascript';
import type { NodeAdapter } from '@nestjs/platform-node';
import type { INestApplication } from '@nestjs/common';
import { inject } from 'vitest';

// Provided by the db, redis and log global setups of the integration run.
declare module 'vitest' {
  export interface ProvidedContext {
    pgAdminUrl: string;
    redis: { url: string };
    redpanda: { brokers: string };
  }
}

export function brokers(): string {
  return inject('redpanda').brokers;
}

/** Creates the production topic names once per Redpanda; later calls find them there. */
export async function ensureTopics(
  topics: { topic: string; partitions: number }[],
  brokerList: string = brokers(),
): Promise<void> {
  const admin = new KafkaJS.Kafka({}).admin({ 'bootstrap.servers': brokerList });
  await admin.connect();
  try {
    const existing = new Set(await admin.listTopics());
    const missing = topics.filter((t) => !existing.has(t.topic));
    if (missing.length > 0) {
      await admin.createTopics({
        topics: missing.map((t) => ({ topic: t.topic, numPartitions: t.partitions })),
      });
    }
  } finally {
    await admin.disconnect();
  }
}

/** Every message of `topic` from the beginning, read by a fresh consumer group. */
export async function readTopic(
  topic: string,
  until: (values: Buffer[]) => boolean,
): Promise<Buffer[]> {
  const values: Buffer[] = [];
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
        if (message.value) values.push(message.value);
        return Promise.resolve();
      },
    });
    const deadline = Date.now() + 20_000;
    while (!until(values)) {
      if (Date.now() > deadline) throw new Error(`timed out reading ${topic}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return values;
  } finally {
    await consumer.disconnect();
  }
}

export function http(app: INestApplication) {
  const adapter = app.getHttpAdapter() as unknown as NodeAdapter;
  return (method: 'GET' | 'POST', url: string, options: { token?: string; body?: string } = {}) =>
    adapter.inject({
      method,
      url,
      ...(options.body === undefined ? {} : { payload: options.body }),
      headers: {
        'content-type': 'application/json',
        ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
      },
    });
}

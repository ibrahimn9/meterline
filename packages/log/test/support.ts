import { randomUUID } from 'node:crypto';

import { KafkaJS } from '@confluentinc/kafka-javascript';
import { createLogger } from '@meterline/observability';
import { inject } from 'vitest';

export const silentLogger = createLogger({ service: 'test', level: 'silent' });

export function brokers(): string {
  return inject('redpanda').brokers;
}

/** A fresh topic name, so tests never see each other's messages. */
export async function createTopic(partitions: number): Promise<string> {
  const topic = `test.${randomUUID()}`;
  const admin = new KafkaJS.Kafka({}).admin({ 'bootstrap.servers': brokers() });
  await admin.connect();
  try {
    await admin.createTopics({ topics: [{ topic, numPartitions: partitions }] });
  } finally {
    await admin.disconnect();
  }
  return topic;
}

/**
 * The group's committed offset per partition; a partition with none is absent.
 *
 * Call it only once the group is settled (it has consumed what the test waits for). librdkafka's
 * admin OffsetFetch handler answers a coordinator error (e.g. while a new group's coordinator is
 * loading) by signalling the consumer-group handle, which an admin client does not have: the
 * process dies with SIGSEGV in rd_kafka_cgrp_op. Production code never calls this.
 */
export async function committedOffsets(
  groupId: string,
  topic: string,
): Promise<Map<number, string>> {
  const admin = new KafkaJS.Kafka({}).admin({ 'bootstrap.servers': brokers() });
  await admin.connect();
  try {
    const [result] = await admin.fetchOffsets({ groupId, topics: [topic] });
    return new Map(
      (result?.partitions ?? [])
        .filter((p) => p.offset !== '-1')
        .map((p) => [p.partition, p.offset]),
    );
  } finally {
    await admin.disconnect();
  }
}

export async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

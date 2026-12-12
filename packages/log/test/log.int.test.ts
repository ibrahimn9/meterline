import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it } from 'vitest';

import {
  connectOffsetReader,
  connectProducer,
  decodeEnvelope,
  encodeEnvelope,
  messageKey,
  startBatchConsumer,
} from '../src/index.ts';
import type { BatchConsumer, PartitionBatch } from '../src/index.ts';
import { javaPartition } from './murmur2.ts';
import { startRedpanda } from '@meterline/testing';

import { brokers, committedOffsets, createTopic, silentLogger, waitFor } from './support.ts';

const TENANT = '0193b2a0-0000-7000-8000-000000000001';
const CUSTOMER = '0193b2a0-0000-7000-8000-000000000002';

function envelope(txn: string) {
  return {
    v: 1 as const,
    tenant_id: TENANT,
    customer_id: CUSTOMER,
    code: 'llm_tokens',
    ts: 1765461802418,
    txn,
    props: '{"tokens":1200}',
    received_at: 1765461802431,
  };
}

const consumers: BatchConsumer[] = [];
afterEach(async () => {
  await Promise.all(consumers.splice(0).map((c) => c.stop()));
});

async function consume(
  topic: string,
  groupId: string,
  handle: (batch: PartitionBatch) => Promise<void>,
): Promise<void> {
  consumers.push(
    await startBatchConsumer({
      brokers: brokers(),
      clientId: 'test',
      logger: silentLogger,
      groupId,
      topic,
      handle,
    }),
  );
}

describe('producer → Redpanda → batch consumer', () => {
  it('delivers every acknowledged message, keyed copies on the partition Kafka would choose', async () => {
    const topic = await createTopic(12);
    const producer = await connectProducer({
      brokers: brokers(),
      clientId: 'test',
      logger: silentLogger,
    });
    // 200 distinct transactions, then the first 20 again as retries.
    const txns = Array.from({ length: 200 }, (_, i) => `req_${String(i)}`);
    const sent = [...txns, ...txns.slice(0, 20)];
    try {
      await producer.send(
        topic,
        sent.map((txn) => ({ key: messageKey(TENANT, txn), value: encodeEnvelope(envelope(txn)) })),
      );
    } finally {
      await producer.disconnect();
    }

    const received: { partition: number; key: string; txn: string }[] = [];
    await consume(topic, `g.${randomUUID()}`, (batch) => {
      for (const record of batch.records) {
        const decoded = decodeEnvelope(record.value);
        if (!decoded.ok) throw new Error(decoded.error);
        expect(decoded.envelope).toEqual(envelope(decoded.envelope.txn));
        received.push({
          partition: batch.partition,
          key: record.key?.toString() ?? '',
          txn: decoded.envelope.txn,
        });
      }
      return Promise.resolve();
    });
    await waitFor(() => received.length >= sent.length);

    expect(received.map((r) => r.txn).sort()).toEqual([...sent].sort());
    for (const r of received) {
      expect(r.key).toBe(messageKey(TENANT, r.txn));
      expect(r.partition).toBe(javaPartition(r.key, 12));
    }
    expect(new Set(received.map((r) => r.partition)).size).toBeGreaterThan(1);
  });

  it('ping answers for an existing topic and rejects for a missing one', async () => {
    const topic = await createTopic(1);
    const producer = await connectProducer({
      brokers: brokers(),
      clientId: 'test',
      logger: silentLogger,
    });
    try {
      await producer.ping(topic);
      await expect(producer.ping(`missing.${randomUUID()}`)).rejects.toThrow();
    } finally {
      await producer.disconnect();
    }
  });

  it('rejects send within the message timeout once the broker is gone, so ingest answers 503', async () => {
    // A broker of its own, so stopping it does not affect the other tests.
    const redpanda = await startRedpanda();
    const producer = await connectProducer({
      brokers: redpanda.brokers,
      clientId: 'test',
      logger: silentLogger,
    });
    try {
      await producer.send('probe', [{ key: 'k', value: Buffer.from('before') }]);
      await redpanda.container.stop();

      const started = Date.now();
      await expect(
        producer.send('probe', [{ key: 'k', value: Buffer.from('after') }]),
      ).rejects.toThrow();
      const elapsed = Date.now() - started;
      // message.timeout.ms = 5000: not acknowledged means rejected, never a hang.
      expect(elapsed).toBeGreaterThan(4_000);
      expect(elapsed).toBeLessThan(10_000);
    } finally {
      await producer.disconnect();
    }
  }, 60_000);

  it('redelivers a failed batch from its first offset and commits only after success', async () => {
    const topic = await createTopic(1);
    const groupId = `g.${randomUUID()}`;
    const producer = await connectProducer({
      brokers: brokers(),
      clientId: 'test',
      logger: silentLogger,
    });
    try {
      await producer.send(
        topic,
        Array.from({ length: 10 }, (_, i) => ({
          key: `k${String(i)}`,
          value: Buffer.from(String(i)),
        })),
      );

      const calls: { first: bigint; committedBefore: string | undefined }[] = [];
      let succeeded = false;
      await consume(topic, groupId, async (batch) => {
        // Read inside the handler: on the retry this is what the failed attempt left behind.
        const committedBefore = (await committedOffsets(groupId, topic)).get(0);
        calls.push({ first: batch.firstOffset, committedBefore });
        if (calls.length === 1) throw new Error('simulated sink failure');
        if (batch.lastOffset === 9n) succeeded = true;
      });
      await waitFor(() => succeeded);
      expect(calls[0]).toEqual({ first: 0n, committedBefore: undefined });
      expect(calls[1]).toEqual({ first: 0n, committedBefore: undefined });
      // The commit follows the successful handler; wait for it rather than race it.
      await waitFor(async () => (await committedOffsets(groupId, topic)).get(0) === '10');

      // A restarted sink in the same group continues after the committed offset.
      await Promise.all(consumers.splice(0).map((c) => c.stop()));
      await producer.send(topic, [{ key: 'k10', value: Buffer.from('10') }]);
      const seen: bigint[] = [];
      await consume(topic, groupId, (batch) => {
        seen.push(...batch.records.map((r) => r.offset));
        return Promise.resolve();
      });
      await waitFor(() => seen.length > 0);
      expect(seen).toEqual([10n]);
    } finally {
      await producer.disconnect();
    }
  });
});

describe('connectOffsetReader (LLD 3 §4, ADR-019)', () => {
  it('reads the end offset of every partition and answers pings', async () => {
    const topic = await createTopic(3);
    const reader = await connectOffsetReader({
      brokers: brokers(),
      clientId: 'test',
      logger: silentLogger,
    });
    const producer = await connectProducer({
      brokers: brokers(),
      clientId: 'test',
      logger: silentLogger,
    });
    try {
      await reader.ping(topic);
      expect(await reader.endOffsets(topic)).toEqual(
        new Map([
          [0, 0n],
          [1, 0n],
          [2, 0n],
        ]),
      );
      const messages = Array.from({ length: 7 }, (_, i) => ({
        key: messageKey(TENANT, `evt_${String(i)}`),
        value: encodeEnvelope(envelope(`evt_${String(i)}`)),
      }));
      await producer.send(topic, messages);
      const ends = await reader.endOffsets(topic);
      expect([...ends.keys()].sort()).toEqual([0, 1, 2]);
      expect([...ends.values()].reduce((a, b) => a + b, 0n)).toBe(7n);
      for (const [partition, end] of ends) {
        const sent = messages.filter((m) => javaPartition(m.key, 3) === partition).length;
        expect(end).toBe(BigInt(sent));
      }
    } finally {
      await producer.disconnect();
      await reader.disconnect();
    }
  });
});

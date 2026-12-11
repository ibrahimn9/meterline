import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { dateTime64, insertEvents, insertRejections } from '../src/index.ts';
import type { EventRow } from '../src/index.ts';
import { createTestClickHouse } from './support.ts';
import type { TestClickHouse } from './support.ts';

let ch: TestClickHouse;

beforeAll(async () => {
  ch = await createTestClickHouse();
});
afterAll(async () => {
  await ch.drop();
});

async function rows<T>(query: string, params: Record<string, unknown>): Promise<T[]> {
  const result = await ch.client.query({ query, query_params: params, format: 'JSONEachRow' });
  return result.json<T>();
}

function event(tenantId: string, i: number, offset: bigint): EventRow {
  return {
    tenantId,
    customerId: '0193b7a0-0000-7000-8000-000000000001',
    code: 'tokens',
    timestampMs: Date.UTC(2026, 11, 1, 10, 0, 0, i),
    transactionId: `evt_${String(i)}`,
    properties: '{"tokens":12345678901234567890.5}',
    receivedAtMs: Date.UTC(2026, 11, 1, 10, 0, 1, 7),
    sourcePartition: 11,
    sourceOffset: offset,
  };
}

describe('insertEvents (LLD 2 §3)', () => {
  it('stores every column exactly: millisecond instants, raw properties, 64-bit offsets', async () => {
    const tenantId = randomUUID();
    const offset = 2n ** 53n + 1n;
    await insertEvents(ch.client, [event(tenantId, 1, offset)], `t:11:${offset}-${offset}`);
    expect(
      await rows(
        `SELECT customer_id, code, toString(timestamp) AS ts, transaction_id, properties,
                toString(received_at) AS received, source_partition, source_offset
           FROM events WHERE tenant_id = {tenantId:UUID}`,
        { tenantId },
      ),
    ).toEqual([
      {
        customer_id: '0193b7a0-0000-7000-8000-000000000001',
        code: 'tokens',
        ts: '2026-12-01 10:00:00.001',
        transaction_id: 'evt_1',
        properties: '{"tokens":12345678901234567890.5}',
        received: '2026-12-01 10:00:01.007',
        source_partition: 11,
        source_offset: '9007199254740993',
      },
    ]);
  });

  it('drops a retry of the same batch token, and keeps a different token', async () => {
    const tenantId = randomUUID();
    const batch = [event(tenantId, 1, 100n), event(tenantId, 2, 101n)];
    await insertEvents(ch.client, batch, `events.raw.v1:3:100-101:${tenantId}`);
    await insertEvents(ch.client, batch, `events.raw.v1:3:100-101:${tenantId}`);
    const count = async () =>
      (
        await rows<{ n: string }>(
          'SELECT count() AS n FROM events WHERE tenant_id = {tenantId:UUID}',
          { tenantId },
        )
      )[0]?.n;
    expect(await count()).toBe('2');
    await insertEvents(ch.client, batch, `events.raw.v1:3:100-102:${tenantId}`);
    expect(await count()).toBe('4');
  });

  it('inserts nothing for an empty batch', async () => {
    await expect(insertEvents(ch.client, [], 'unused')).resolves.toBeUndefined();
  });
});

describe('insertRejections (LLD 2 §2)', () => {
  it('stores sink and ingest stage rows', async () => {
    const tenantId = randomUUID();
    await insertRejections(ch.client, [
      {
        tenantId,
        rejectedAtMs: Date.UTC(2026, 11, 11, 9, 30),
        stage: 'sink',
        reason: 'invalid_envelope',
        transactionId: '',
        sample: '{"v":2}',
      },
    ]);
    expect(
      await rows(
        `SELECT toString(rejected_at) AS at, stage, reason, transaction_id, sample
           FROM ingest_rejections WHERE tenant_id = {tenantId:UUID}`,
        { tenantId },
      ),
    ).toEqual([
      {
        at: '2026-12-11 09:30:00.000',
        stage: 'sink',
        reason: 'invalid_envelope',
        transaction_id: '',
        sample: '{"v":2}',
      },
    ]);
  });
});

describe('dateTime64', () => {
  it('formats UTC milliseconds and refuses instants ClickHouse cannot store', () => {
    expect(dateTime64(0)).toBe('1970-01-01 00:00:00.000');
    expect(dateTime64(Date.UTC(2299, 11, 31, 23, 59, 59, 999))).toBe('2299-12-31 23:59:59.999');
    expect(() => dateTime64(Date.UTC(2300, 0, 1))).toThrow(RangeError);
    expect(() => dateTime64(Date.UTC(1899, 11, 31))).toThrow(RangeError);
    expect(() => dateTime64(1.5)).toThrow(RangeError);
  });
});

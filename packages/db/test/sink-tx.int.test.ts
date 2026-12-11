import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { advanceWatermark, readWatermarks, registerEvents } from '../src/index.ts';
import { seedTenant } from './seed.ts';
import type { SeededTenant } from './seed.ts';
import { createTestDatabase } from './support.ts';
import type { TestDatabase } from './support.ts';

let t: TestDatabase;
let a: SeededTenant;
let b: SeededTenant;

beforeAll(async () => {
  t = await createTestDatabase();
  a = await seedTenant(t.admin, 'ACME');
  b = await seedTenant(t.admin, 'GLOBEX');
});
afterAll(async () => {
  await t.drop();
});

const eventTs = new Date('2026-12-01T10:00:00.000Z');

async function registryCount(tenantId: string): Promise<number> {
  const { rows } = await t.admin.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM event_registry WHERE tenant_id = $1',
    [tenantId],
  );
  return rows[0]?.n ?? -1;
}

describe('withSinkTx (LLD 3 §3.1)', () => {
  it('writes several tenants and the watermark in one transaction', async () => {
    const before = [await registryCount(a.tenantId), await registryCount(b.tenantId)];
    await t.db.withSinkTx(async (tx) => {
      await tx.asTenant(a.tenantId, (inner) =>
        registerEvents(inner, a.tenantId, [
          { transactionId: 'sink_1', customerId: a.customerId, eventTs },
        ]),
      );
      await tx.asTenant(b.tenantId, (inner) =>
        registerEvents(inner, b.tenantId, [
          { transactionId: 'sink_1', customerId: b.customerId, eventTs },
        ]),
      );
      await advanceWatermark(tx, 'test.topic', 0, 10n);
    });
    expect([await registryCount(a.tenantId), await registryCount(b.tenantId)]).toEqual(
      before.map((n) => n + 1),
    );
    const marks = await t.db.withSinkTx((tx) => readWatermarks(tx, 'test.topic'));
    expect(marks).toEqual(new Map([[0, 10n]]));
  });

  it('commits nothing, watermark included, when the batch fails after a tenant group', async () => {
    const before = await registryCount(a.tenantId);
    const failure = t.db.withSinkTx(async (tx) => {
      await tx.asTenant(a.tenantId, (inner) =>
        registerEvents(inner, a.tenantId, [
          { transactionId: 'sink_rollback', customerId: a.customerId, eventTs },
        ]),
      );
      await advanceWatermark(tx, 'test.rollback', 0, 99n);
      throw new Error('ClickHouse insert failed');
    });
    await expect(failure).rejects.toThrow('ClickHouse insert failed');
    const { rows } = await t.admin.query(
      `SELECT 1 FROM sink_watermarks WHERE topic = 'test.rollback'`,
    );
    expect(rows).toHaveLength(0);
    expect(await registryCount(a.tenantId)).toBe(before);
  });

  it('sees no tenant rows outside asTenant, and only that tenant inside it', async () => {
    await t.db.withSinkTx(async (tx) => {
      const outside = await tx.query('SELECT 1 FROM event_registry');
      expect(outside.rows).toHaveLength(0);
      const inside = await tx.asTenant(a.tenantId, (inner) =>
        inner.query<{ tenant_id: string }>('SELECT DISTINCT tenant_id FROM event_registry'),
      );
      expect(inside.rows).toEqual([{ tenant_id: a.tenantId }]);
      // Cleared again after the group.
      const after = await tx.query('SELECT 1 FROM event_registry');
      expect(after.rows).toHaveLength(0);
    });
  });

  it('rejects a tenant row written under another tenant (RLS WITH CHECK)', async () => {
    const wrong = t.db.withSinkTx((tx) =>
      tx.asTenant(a.tenantId, (inner) =>
        registerEvents(inner, b.tenantId, [
          { transactionId: 'sink_wrong', customerId: b.customerId, eventTs },
        ]),
      ),
    );
    await expect(wrong).rejects.toThrow(/row-level security/);
  });

  it('refuses overlapping asTenant calls and a non-uuid tenant', async () => {
    await t.db.withSinkTx(async (tx) => {
      await expect(tx.asTenant('acme', () => Promise.resolve())).rejects.toThrow(TypeError);
      let release: () => void = () => undefined;
      const first = tx.asTenant(
        a.tenantId,
        () => new Promise<void>((resolve) => (release = resolve)),
      );
      await expect(tx.asTenant(b.tenantId, () => Promise.resolve())).rejects.toThrow(/overlap/);
      // Let the first group's set_config run before releasing it.
      await new Promise((resolve) => setTimeout(resolve, 20));
      release();
      await first;
    });
  });
});

describe('advanceWatermark (LLD 3 §4)', () => {
  it('never moves backwards when a shorter batch is replayed', async () => {
    await t.db.withSinkTx((tx) => advanceWatermark(tx, 'test.mono', 3, 500n));
    await t.db.withSinkTx((tx) => advanceWatermark(tx, 'test.mono', 3, 200n));
    expect(await t.db.withSinkTx((tx) => readWatermarks(tx, 'test.mono'))).toEqual(
      new Map([[3, 500n]]),
    );
    await t.db.withSinkTx((tx) => advanceWatermark(tx, 'test.mono', 3, 2n ** 40n));
    expect(await t.db.withSinkTx((tx) => readWatermarks(tx, 'test.mono'))).toEqual(
      new Map([[3, 2n ** 40n]]),
    );
  });
});

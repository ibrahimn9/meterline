import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { findRegistryEntry, registerEvents, txnKey } from '../src/index.ts';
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

describe('txnKey (LLD 1 §3.5)', () => {
  it('is the first 16 bytes of SHA-256(transaction_id) as a uuid, same as PostgreSQL computes', async () => {
    for (const id of ['evt_1', 'ünïcødé-🙂', 'x'.repeat(255)]) {
      const { rows } = await t.admin.query<{ key: string }>(
        `SELECT encode(substring(sha256(convert_to($1, 'UTF8')) FROM 1 FOR 16), 'hex')::uuid::text AS key`,
        [id],
      );
      expect(txnKey(id)).toBe(rows[0]?.key);
    }
  });
});

describe('registerEvents (ADR-003 layer 2)', () => {
  it('reports inserted = true the first time and false for a duplicate', async () => {
    const entry = (transactionId: string) => ({ transactionId, customerId: a.customerId, eventTs });

    const first = await t.db.withTenantTx(a.tenantId, (tx) =>
      registerEvents(tx, a.tenantId, [entry('evt_1'), entry('evt_2')]),
    );
    expect(first).toEqual([
      { txnKey: txnKey('evt_1'), inserted: true },
      { txnKey: txnKey('evt_2'), inserted: true },
    ]);

    const second = await t.db.withTenantTx(a.tenantId, (tx) =>
      registerEvents(tx, a.tenantId, [entry('evt_1'), entry('evt_3')]),
    );
    expect(new Map(second.map((o) => [o.txnKey, o.inserted]))).toEqual(
      new Map([
        [txnKey('evt_1'), false],
        [txnKey('evt_3'), true],
      ]),
    );

    // Duplicates are counted, and the first-seen record is never overwritten.
    const { rows } = await t.admin.query(
      `SELECT duplicate_count, last_duplicate_at IS NOT NULL AS has_dup_time, event_ts
       FROM event_registry WHERE tenant_id = $1 AND txn_key = $2`,
      [a.tenantId, txnKey('evt_1')],
    );
    expect(rows).toEqual([{ duplicate_count: 1, has_dup_time: true, event_ts: eventTs }]);
  });

  it('keys duplicates by (tenant, transaction_id) only (BR-10)', async () => {
    const later = new Date(eventTs.getTime() + 60_000);
    const sameIdOtherTimestamp = await t.db.withTenantTx(a.tenantId, (tx) =>
      registerEvents(tx, a.tenantId, [
        { transactionId: 'evt_2', customerId: a.customerId, eventTs: later },
      ]),
    );
    expect(sameIdOtherTimestamp).toEqual([{ txnKey: txnKey('evt_2'), inserted: false }]);

    const sameIdOtherTenant = await t.db.withTenantTx(b.tenantId, (tx) =>
      registerEvents(tx, b.tenantId, [
        { transactionId: 'evt_1', customerId: b.customerId, eventTs },
      ]),
    );
    expect(sameIdOtherTenant).toEqual([{ txnKey: txnKey('evt_1'), inserted: true }]);
  });

  it('is invisible across tenants and refuses rows for another tenant', async () => {
    const seenByB = await t.db.withTenantTx(b.tenantId, (tx) =>
      tx.query('SELECT 1 FROM event_registry WHERE tenant_id = $1', [a.tenantId]),
    );
    expect(seenByB.rowCount).toBe(0);

    await expect(
      t.db.withTenantTx(b.tenantId, (tx) =>
        registerEvents(tx, a.tenantId, [
          { transactionId: 'evt_x', customerId: a.customerId, eventTs },
        ]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('commits nothing when the surrounding transaction rolls back', async () => {
    await expect(
      t.db.withTenantTx(a.tenantId, async (tx) => {
        await registerEvents(tx, a.tenantId, [
          { transactionId: 'evt_rb', customerId: a.customerId, eventTs },
        ]);
        throw new Error('ClickHouse insert failed');
      }),
    ).rejects.toThrow('ClickHouse insert failed');
    const retry = await t.db.withTenantTx(a.tenantId, (tx) =>
      registerEvents(tx, a.tenantId, [
        { transactionId: 'evt_rb', customerId: a.customerId, eventTs },
      ]),
    );
    expect(retry).toEqual([{ txnKey: txnKey('evt_rb'), inserted: true }]);
  });

  it('returns an empty result for an empty batch without a query', async () => {
    const result = await t.db.withTenantTx(a.tenantId, (tx) => registerEvents(tx, a.tenantId, []));
    expect(result).toEqual([]);
  });
});

describe('findRegistryEntry (FR-ING-10, ADR-019)', () => {
  it('returns the first-seen record with its duplicate count and the customer external id', async () => {
    const entry = { transactionId: 'evt_lookup', customerId: a.customerId, eventTs };
    await t.db.withTenantTx(a.tenantId, (tx) => registerEvents(tx, a.tenantId, [entry]));
    const fresh = await t.db.withTenantTx(a.tenantId, (tx) =>
      findRegistryEntry(tx, a.tenantId, 'evt_lookup'),
    );
    expect(fresh).toMatchObject({
      customerId: a.customerId,
      customerExternalId: 'cust-1',
      eventTs,
      duplicateCount: 0,
      lastDuplicateAt: null,
    });
    expect(fresh?.firstSeenAt).toBeInstanceOf(Date);

    for (let i = 0; i < 4; i += 1) {
      await t.db.withTenantTx(a.tenantId, (tx) => registerEvents(tx, a.tenantId, [entry]));
    }
    const after = await t.db.withTenantTx(a.tenantId, (tx) =>
      findRegistryEntry(tx, a.tenantId, 'evt_lookup'),
    );
    expect(after?.duplicateCount).toBe(4);
    expect(after?.lastDuplicateAt).toBeInstanceOf(Date);
    expect(after?.firstSeenAt).toEqual(fresh?.firstSeenAt);
  });

  it('returns null for an unknown id and for another tenant’s id (RLS)', async () => {
    await t.db.withTenantTx(a.tenantId, (tx) =>
      registerEvents(tx, a.tenantId, [
        { transactionId: 'evt_only_a', customerId: a.customerId, eventTs },
      ]),
    );
    expect(
      await t.db.withTenantTx(a.tenantId, (tx) => findRegistryEntry(tx, a.tenantId, 'evt_none')),
    ).toBeNull();
    expect(
      await t.db.withTenantTx(b.tenantId, (tx) => findRegistryEntry(tx, b.tenantId, 'evt_only_a')),
    ).toBeNull();
    // Even a wrong tenant argument cannot read across: RLS filters on the transaction's tenant.
    expect(
      await t.db.withTenantTx(b.tenantId, (tx) => findRegistryEntry(tx, a.tenantId, 'evt_only_a')),
    ).toBeNull();
  });
});

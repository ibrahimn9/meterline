import { setTimeout as sleep } from 'node:timers/promises';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { allocateCreditNoteNumber, allocateInvoiceNumber } from '../src/index.ts';
import { seedTenant } from './seed.ts';
import type { SeededTenant } from './seed.ts';
import { createTestDatabase } from './support.ts';
import type { TestDatabase } from './support.ts';

let t: TestDatabase;
let a: SeededTenant;
let b: SeededTenant;

beforeAll(async () => {
  t = await createTestDatabase({ maxConnections: 10 });
  a = await seedTenant(t.admin, 'ACME');
  b = await seedTenant(t.admin, 'GLOBEX');
});
afterAll(async () => {
  await t.drop();
});

class Abort extends Error {}

describe('allocateInvoiceNumber (BR-54, LLD 4 §5)', () => {
  it('formats <PREFIX>-<YYYY>-<NNNNNN> and counts per tenant and year', async () => {
    const next = (tenant: SeededTenant, year: number) =>
      t.db.withTenantTx(tenant.tenantId, (tx) =>
        allocateInvoiceNumber(tx, { tenantId: tenant.tenantId, prefix: tenant.prefix, year }),
      );
    expect(await next(a, 2027)).toBe('ACME-2027-000001');
    expect(await next(a, 2027)).toBe('ACME-2027-000002');
    expect(await next(a, 2028)).toBe('ACME-2028-000001');
    expect(await next(b, 2027)).toBe('GLOBEX-2027-000001');
  });

  it('numbers credit notes from a counter of their own (ADR-021)', async () => {
    const credit = (year: number) =>
      t.db.withTenantTx(a.tenantId, (tx) =>
        allocateCreditNoteNumber(tx, { tenantId: a.tenantId, prefix: 'ACME', year }),
      );
    expect(await credit(2027)).toBe('ACME-CN-2027-000001');
    expect(await credit(2027)).toBe('ACME-CN-2027-000002');
    // The invoice counter of the same year is untouched.
    const invoice = await t.db.withTenantTx(a.tenantId, (tx) =>
      allocateInvoiceNumber(tx, { tenantId: a.tenantId, prefix: 'ACME', year: 2027 }),
    );
    expect(invoice).toBe('ACME-2027-000003');
  });

  it('is gapless and unique under concurrency, with rolled-back transactions', async () => {
    const attempts = 60;
    const year = 2030;
    const outcomes = await Promise.allSettled(
      Array.from({ length: attempts }, (_, i) =>
        t.db.withTenantTx(a.tenantId, async (tx) => {
          const number = await allocateInvoiceNumber(tx, {
            tenantId: a.tenantId,
            prefix: 'ACME',
            year,
          });
          // Hold the counter lock a little so other transactions queue behind it.
          await sleep(2);
          if (i % 3 === 0) throw new Abort(number);
          return number;
        }),
      ),
    );

    const committed = outcomes.flatMap((o) => (o.status === 'fulfilled' ? [o.value] : []));
    const failures = outcomes.flatMap((o) =>
      o.status === 'rejected' ? [o.reason as unknown] : [],
    );
    expect(failures.every((reason) => reason instanceof Abort)).toBe(true);
    expect(failures).toHaveLength(attempts / 3);

    const sequence = committed.map((n) => Number(n.split('-')[2])).sort((x, y) => x - y);
    expect(sequence).toEqual(Array.from({ length: committed.length }, (_, i) => i + 1));
    const { rows } = await t.admin.query(
      'SELECT last_value FROM invoice_number_counters WHERE tenant_id = $1 AND year = $2',
      [a.tenantId, year],
    );
    expect(rows).toEqual([{ last_value: committed.length }]);
  });
});

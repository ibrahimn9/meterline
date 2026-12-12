import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { enqueueJob } from '../src/index.ts';
import { seedTenant } from './seed.ts';
import type { SeededTenant } from './seed.ts';
import { createTestDatabase, expectPgError } from './support.ts';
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

async function jobs(): Promise<
  { task_identifier: string; key: string | null; queue_name: string | null; payload: unknown }[]
> {
  const { rows } = await t.admin.query<{
    task_identifier: string;
    key: string | null;
    queue_name: string | null;
    payload: unknown;
  }>(`SELECT t.identifier AS task_identifier, j.key, q.queue_name, j.payload
     FROM graphile_worker._private_jobs j
     JOIN graphile_worker._private_tasks t ON t.id = j.task_id
     LEFT JOIN graphile_worker._private_job_queues q ON q.id = j.job_queue_id
     ORDER BY j.id`);
  return rows;
}

describe('enqueue_job: the transactional outbox (ADR-007)', () => {
  it('enqueues inside the tenant transaction, with the key namespaced by tenant', async () => {
    await t.db.withTenantTx(a.tenantId, (tx) =>
      enqueueJob(tx, {
        task: 'close_period',
        payload: { tenantId: a.tenantId, subscriptionId: a.subscriptionId },
        jobKey: `close:${a.subscriptionId}:2026-12-01`,
        queue: `billing:${a.tenantId}`,
      }),
    );
    expect(await jobs()).toEqual([
      {
        task_identifier: 'close_period',
        key: `${a.tenantId}:close:${a.subscriptionId}:2026-12-01`,
        queue_name: `billing:${a.tenantId}`,
        payload: { tenantId: a.tenantId, subscriptionId: a.subscriptionId },
      },
    ]);
  });

  it('commits nothing when the transaction rolls back', async () => {
    const before = (await jobs()).length;
    await expect(
      t.db.withTenantTx(a.tenantId, async (tx) => {
        await enqueueJob(tx, { task: 'deliver_webhook', payload: { tenantId: a.tenantId } });
        throw new Error('the state change failed');
      }),
    ).rejects.toThrow('the state change failed');
    expect(await jobs()).toHaveLength(before);
  });

  it('refuses a payload for another tenant (FR-TEN-07)', async () => {
    await expectPgError(
      t.db.withTenantTx(a.tenantId, (tx) =>
        enqueueJob(tx, { task: 'close_period', payload: { tenantId: b.tenantId } }),
      ),
      '42501',
      /payload tenantId/,
    );
  });

  it('refuses tasks a tenant change may not cause', async () => {
    await expectPgError(
      t.db.withTenantTx(a.tenantId, (tx) =>
        tx.query("SELECT enqueue_job('schedule_period_closes', $1::jsonb)", [
          JSON.stringify({ tenantId: a.tenantId }),
        ]),
      ),
      '42501',
      /cannot be enqueued/,
    );
  });

  it('gives meterline_app no direct access to the job tables', async () => {
    await expectPgError(
      t.db.withTenantTx(a.tenantId, (tx) =>
        tx.query('SELECT * FROM graphile_worker._private_jobs'),
      ),
      '42501',
      /permission denied/,
    );
  });

  it('refuses meterline_system, which works the queue but is no tenant', async () => {
    await expectPgError(
      t.db.withSystemTx((tx) => tx.query("SELECT enqueue_job('close_period', '{}'::jsonb)")),
      '42501',
      /permission denied/,
    );
    // …and can read the queue it works.
    const { rows } = await t.db.withSystemTx((tx) =>
      tx.query<{ n: number }>('SELECT count(*)::int AS n FROM graphile_worker._private_jobs'),
    );
    expect(rows[0]?.n).toBeGreaterThan(0);
  });
});

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  dueActivations,
  addJobIfAbsent,
  countJobsByState,
  duePeriodCloses,
  dueUsageThresholds,
  listUsageThresholds,
  pruneIdempotencyKeys,
  recordThresholdReached,
} from '../src/index.ts';
import { seedTenant } from './seed.ts';
import type { SeededTenant } from './seed.ts';
import { createTestDatabase, expectPgError } from './support.ts';
import type { TestDatabase } from './support.ts';

let t: TestDatabase;
let a: SeededTenant;
let b: SeededTenant;

// Both seeded subscriptions run [2026-12-01, 2027-01-01) with the default 24 h grace (BR-50).
const GRACE_OVER = new Date('2027-01-02T00:00:00Z');
const IN_GRACE = new Date('2027-01-01T23:59:59Z');

beforeAll(async () => {
  t = await createTestDatabase();
  a = await seedTenant(t.admin, 'ACME');
  b = await seedTenant(t.admin, 'GLOBEX');
});
afterAll(async () => {
  await t.drop();
});

describe('due_period_closes (LLD 4 §4.1)', () => {
  it('lists every tenant’s periods once their grace window has passed', async () => {
    expect(await t.db.withSystemTx((tx) => duePeriodCloses(tx, IN_GRACE))).toEqual([]);
    const due = await t.db.withSystemTx((tx) => duePeriodCloses(tx, GRACE_OVER));
    expect(due.map((d) => d.subscriptionId).sort()).toEqual(
      [a.subscriptionId, b.subscriptionId].sort(),
    );
    expect(due[0]).toMatchObject({
      periodStart: new Date('2026-12-01T00:00:00Z'),
      periodEnd: new Date('2027-01-01T00:00:00Z'),
    });
  });

  it('follows each tenant’s own grace hours', async () => {
    await t.admin.query('UPDATE tenants SET grace_hours = 0 WHERE id = $1', [b.tenantId]);
    const due = await t.db.withSystemTx((tx) => duePeriodCloses(tx, IN_GRACE));
    expect(due.map((d) => d.subscriptionId)).toEqual([b.subscriptionId]);
    await t.admin.query('UPDATE tenants SET grace_hours = 24 WHERE id = $1', [b.tenantId]);
  });

  it('skips periods that already have an invoice, and ended subscriptions', async () => {
    await t.admin.query(
      `INSERT INTO invoices (tenant_id, customer_id, subscription_id, period_start, period_end,
                             plan_version_id)
       VALUES ($1, $2, $3, '2026-12-01', '2027-01-01', $4)`,
      [a.tenantId, a.customerId, a.subscriptionId, a.planVersionId],
    );
    await t.admin.query(`UPDATE subscriptions SET status = 'terminated' WHERE id = $1`, [
      b.subscriptionId,
    ]);
    expect(await t.db.withSystemTx((tx) => duePeriodCloses(tx, GRACE_OVER))).toEqual([]);
    await t.admin.query(`UPDATE subscriptions SET status = 'active' WHERE id = $1`, [
      b.subscriptionId,
    ]);
  });
});

describe('due_activations (BR-40)', () => {
  it('lists pending subscriptions whose start has arrived, across tenants', async () => {
    const { rows } = await t.admin.query<{ id: string }>(
      `WITH c AS (INSERT INTO customers (tenant_id, external_id, name)
                  VALUES ($1, 'later', 'Later') RETURNING id)
       INSERT INTO subscriptions (tenant_id, customer_id, plan_version_id, status, started_at,
                                  anchor_day, current_period_start, current_period_end)
       SELECT $1, c.id, $2, 'pending', '2027-02-10T12:00:00Z', 10, '2027-02-10T12:00:00Z',
              '2027-03-10' FROM c RETURNING id`,
      [a.tenantId, a.planVersionId],
    );
    const before = new Date('2027-02-10T11:59:59Z');
    expect(await t.db.withSystemTx((tx) => dueActivations(tx, before))).toEqual([]);
    const at = new Date('2027-02-10T12:00:00Z');
    expect(await t.db.withSystemTx((tx) => dueActivations(tx, at))).toEqual([
      { tenantId: a.tenantId, subscriptionId: rows[0]?.id },
    ]);
    // A read only: the activation itself happens in the tenant's transaction.
    const status = await t.admin.query<{ status: string }>(
      'SELECT status FROM subscriptions WHERE id = $1',
      [rows[0]?.id],
    );
    expect(status.rows[0]?.status).toBe('pending');
    await t.admin.query('DELETE FROM subscriptions WHERE id = $1', [rows[0]?.id]);
  });
});

describe('prune_idempotency_keys (LLD 6 §1)', () => {
  it('deletes only keys older than the cutoff, across tenants', async () => {
    const dayAgo = new Date(Date.now() - 24 * 3_600_000);
    expect(await t.db.withSystemTx((tx) => pruneIdempotencyKeys(tx, dayAgo))).toBe(0);
    const later = new Date(Date.now() + 3_600_000);
    expect(await t.db.withSystemTx((tx) => pruneIdempotencyKeys(tx, later))).toBe(2);
  });
});

describe('addJobIfAbsent', () => {
  it('keeps the queued job when the same key is added again', async () => {
    const key = `${a.tenantId}:close:${a.subscriptionId}:2027-01-01T00:00:00.000Z`;
    const job = { task: 'close_period', jobKey: key, queue: `billing:${a.tenantId}` };
    await t.db.withSystemTx((tx) =>
      addJobIfAbsent(tx, { ...job, payload: { tenantId: a.tenantId, barrier: [1, 2] } }),
    );
    await t.db.withSystemTx((tx) =>
      addJobIfAbsent(tx, { ...job, payload: { tenantId: a.tenantId } }),
    );
    const { rows } = await t.admin.query<{ payload: unknown }>(
      'SELECT payload FROM graphile_worker._private_jobs WHERE key = $1',
      [key],
    );
    expect(rows).toEqual([{ payload: { tenantId: a.tenantId, barrier: [1, 2] } }]);
  });
});

describe('due_usage_thresholds (ADR-027)', () => {
  const NOW = new Date('2026-12-15T00:00:00Z');
  const PERIOD = new Date('2026-12-01T00:00:00Z');

  it('lists thresholds not yet reached in the current period, and only those', async () => {
    const due = await t.db.withSystemTx((tx) => dueUsageThresholds(tx, NOW));
    expect(due.map((d) => d.tenantId).sort()).toEqual([a.tenantId, b.tenantId].sort());
    const mine = due.find((d) => d.tenantId === a.tenantId);
    expect(mine).toMatchObject({
      customerId: a.customerId,
      subscriptionId: a.subscriptionId,
      periodStart: PERIOD,
      periodEnd: new Date('2027-01-01T00:00:00Z'),
    });

    const reached = (thresholdId: string) =>
      t.db.withTenantTx(a.tenantId, (tx) =>
        recordThresholdReached(tx, a.tenantId, {
          thresholdId,
          subscriptionId: a.subscriptionId,
          periodStart: PERIOD,
          trigger: '1000',
          quantity: '1000.5',
          reachedAt: NOW,
        }),
      );
    expect(await reached(mine?.thresholdId ?? '')).toBe(true);
    // Once per period: the second record adds nothing, so no second webhook.
    expect(await reached(mine?.thresholdId ?? '')).toBe(false);
    const after = await t.db.withSystemTx((tx) => dueUsageThresholds(tx, NOW));
    expect(after.map((d) => d.tenantId)).toEqual([b.tenantId]);

    const [listed] = await t.db.withTenantTx(a.tenantId, (tx) =>
      listUsageThresholds(tx, a.tenantId, a.customerId),
    );
    expect(listed?.lastReached).toEqual({
      periodStart: PERIOD,
      trigger: '1000.000000000000',
      quantity: '1000.500000000000',
      reachedAt: NOW,
    });
  });

  it('skips terminated subscriptions and periods that have not started', async () => {
    await t.admin.query(`UPDATE subscriptions SET status = 'terminated' WHERE id = $1`, [
      b.subscriptionId,
    ]);
    expect(await t.db.withSystemTx((tx) => dueUsageThresholds(tx, NOW))).toEqual([]);
    await t.admin.query(`UPDATE subscriptions SET status = 'active' WHERE id = $1`, [
      b.subscriptionId,
    ]);
    const before = new Date('2026-11-30T23:59:59Z');
    expect(await t.db.withSystemTx((tx) => dueUsageThresholds(tx, before))).toEqual([]);
  });

  it("cannot record a notification for another tenant's threshold", async () => {
    const [theirs] = await t.db.withSystemTx((tx) => dueUsageThresholds(tx, NOW));
    const recorded = await t.db.withTenantTx(a.tenantId, (tx) =>
      recordThresholdReached(tx, a.tenantId, {
        thresholdId: theirs?.thresholdId ?? '',
        subscriptionId: a.subscriptionId,
        periodStart: new Date('2027-05-01T00:00:00Z'),
        trigger: '1',
        quantity: '1',
        reachedAt: NOW,
      }),
    );
    expect(recorded).toBe(false);
  });
});

describe('privileges (ADR-020)', () => {
  it('gives meterline_system no direct access to tenant tables', async () => {
    await expectPgError(
      t.db.withSystemTx((tx) => tx.query('SELECT * FROM subscriptions')),
      '42501',
      /permission denied/,
    );
  });

  it('does not let a tenant transaction call the cross-tenant functions', async () => {
    await expectPgError(
      t.db.withTenantTx(a.tenantId, (tx) => duePeriodCloses(tx, GRACE_OVER)),
      '42501',
      /permission denied/,
    );
    await expectPgError(
      t.db.withTenantTx(a.tenantId, (tx) => dueUsageThresholds(tx, GRACE_OVER)),
      '42501',
      /permission denied/,
    );
    await expectPgError(
      t.db.withTenantTx(a.tenantId, (tx) => pruneIdempotencyKeys(tx, GRACE_OVER)),
      '42501',
      /permission denied/,
    );
  });
});

describe('countJobsByState (NFR-OBS-01)', () => {
  it('counts jobs per task as queued, running or failed', async () => {
    const key = (n: string) => `${a.tenantId}:metrics:${n}`;
    await t.db.withSystemTx(async (tx) => {
      for (const n of ['q1', 'q2', 'run', 'dead']) {
        await addJobIfAbsent(tx, { task: 'metrics_probe', payload: {}, jobKey: key(n) });
      }
    });
    // One locked by a worker, one out of attempts, as graphile-worker leaves them.
    await t.admin.query(
      `UPDATE graphile_worker._private_jobs SET locked_at = now(), locked_by = 'w1' WHERE key = $1`,
      [key('run')],
    );
    await t.admin.query(
      `UPDATE graphile_worker._private_jobs SET attempts = max_attempts WHERE key = $1`,
      [key('dead')],
    );
    const counts = await t.db.withSystemTx((tx) => countJobsByState(tx));
    expect(counts.filter((c) => c.task === 'metrics_probe')).toEqual([
      { task: 'metrics_probe', state: 'failed', count: 1 },
      { task: 'metrics_probe', state: 'queued', count: 2 },
      { task: 'metrics_probe', state: 'running', count: 1 },
    ]);
  });
});

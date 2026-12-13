import type { Runner } from 'graphile-worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startWorker } from '../src/runner.ts';
import { schedulePeriodCloses } from '../src/tasks.ts';
import { createHarness, seedBilling } from './support.ts';
import type { Billing, Harness } from './support.ts';

/** Subscriptions of one tenant, all due at once: more than the shards, so they share queues. */
const SUBSCRIPTIONS = 16;

let h: Harness;
let shards: Billing;
let runner: Runner | undefined;

beforeAll(async () => {
  h = await createHarness();
  shards = await seedBilling(h.t, 'SHARDS', {
    startedAt: '2026-11-01T00:00:00Z',
    anchorDay: 1,
    firstPeriodEnd: '2026-12-01T00:00:00Z',
  });
  // More customers on the same plan version, each with its own due subscription.
  await h.t.admin.query(
    `WITH c AS (
       INSERT INTO customers (tenant_id, external_id, name)
       SELECT $1, 'shard-' || n, 'Shard ' || n FROM generate_series(2, $2) AS n
       RETURNING id)
     INSERT INTO subscriptions (tenant_id, customer_id, plan_version_id, status, started_at,
                                anchor_day, current_period_start, current_period_end)
     SELECT s.tenant_id, c.id, s.plan_version_id, 'active', s.started_at, s.anchor_day,
            s.current_period_start, s.current_period_end
       FROM c, subscriptions s WHERE s.id = $3`,
    [shards.tenantId, SUBSCRIPTIONS, shards.subscriptionId],
  );
  h.setEndOffsets({ 0: 3n });
  await h.setWatermark(0, 3n);
});
afterAll(async () => {
  await runner?.stop();
  await h.close();
});

describe("one tenant's period closes on sharded queues (ADR-025)", () => {
  it('runs them on several queues and numbers every invoice gaplessly (BR-54)', async () => {
    const now = new Date('2026-12-02T00:00:10Z');
    h.setNow(now.toISOString());
    expect((await schedulePeriodCloses(h.t.db, now)).queued).toBe(SUBSCRIPTIONS);

    const { rows: queues } = await h.t.admin.query<{ queue_name: string }>(
      `SELECT DISTINCT q.queue_name FROM graphile_worker._private_jobs j
       JOIN graphile_worker._private_job_queues q ON q.id = j.job_queue_id`,
    );
    expect(queues.length).toBeGreaterThan(1);
    for (const { queue_name } of queues) {
      expect(queue_name).toMatch(new RegExp(`^billing:${shards.tenantId}:[0-3]$`));
    }

    // Started only now, so every queued job was still there to be read above.
    runner = await startWorker(
      { ...h.deps, db: h.t.db },
      { systemUrl: h.t.systemUrl, crontab: '', concurrency: 4, pollIntervalMs: 200 },
    );

    const finalized = async () =>
      (
        await h.t.admin.query<{ number: string }>(
          `SELECT number FROM invoices WHERE tenant_id = $1 AND number IS NOT NULL`,
          [shards.tenantId],
        )
      ).rows.map((r) => r.number);
    const deadline = Date.now() + 30_000;
    while ((await finalized()).length < SUBSCRIPTIONS && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect((await finalized()).sort()).toEqual(
      Array.from(
        { length: SUBSCRIPTIONS },
        (_, i) => `SHARDS-2026-${String(i + 1).padStart(6, '0')}`,
      ),
    );
  });
});

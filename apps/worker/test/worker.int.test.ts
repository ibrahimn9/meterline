import type { Runner } from 'graphile-worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startWorker } from '../src/runner.ts';
import { schedulePeriodCloses } from '../src/tasks.ts';
import { createHarness, seedBilling, usage } from './support.ts';
import type { Billing, Harness } from './support.ts';

let h: Harness;
let initech: Billing;
let runner: Runner;

beforeAll(async () => {
  h = await createHarness();
  initech = await seedBilling(h.t, 'INITECH', {
    startedAt: '2026-11-01T00:00:00Z',
    anchorDay: 1,
    firstPeriodEnd: '2026-12-01T00:00:00Z',
  });
  await usage(h.ch.client, initech, [{ at: '2026-11-05T00:00:00Z', tokens: 50 }]);
  h.setEndOffsets({ 0: 3n });
  await h.setWatermark(0, 3n);
  runner = await startWorker(
    { ...h.deps, db: h.t.db },
    { systemUrl: h.t.systemUrl, crontab: '', pollIntervalMs: 200 },
  );
});
afterAll(async () => {
  await runner.stop();
  await h.close();
});

async function invoices(): Promise<{ number: string; total_cents: string }[]> {
  const { rows } = await h.t.admin.query<{ number: string; total_cents: string }>(
    `SELECT number, total_cents::text FROM invoices WHERE subscription_id = $1`,
    [initech.subscriptionId],
  );
  return rows;
}

describe('the worker process (ADR-007, LLD 4 §4.1)', () => {
  it('schedules due closes as meterline_system and runs them to an invoice', async () => {
    const now = new Date('2026-12-02T00:00:10Z');
    h.setNow(now.toISOString());
    expect(await schedulePeriodCloses(h.t.db, now)).toEqual({ activated: 0, queued: 1 });
    // The key deduplicates a second scheduler run.
    expect(await schedulePeriodCloses(h.t.db, now)).toEqual({ activated: 0, queued: 1 });

    const deadline = Date.now() + 15_000;
    while ((await invoices()).length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // 30 base + (50 − 10 free) × 0.5 = 50.00
    expect(await invoices()).toEqual([{ number: 'INITECH-2026-000001', total_cents: '5000' }]);
    const { rows } = await h.t.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM graphile_worker._private_jobs j
       JOIN graphile_worker._private_tasks t ON t.id = j.task_id
       WHERE t.identifier = 'close_period'`,
    );
    expect(rows[0]?.n).toBe(0);
  });
});

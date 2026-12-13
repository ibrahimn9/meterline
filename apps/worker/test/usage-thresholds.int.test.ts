import { randomUUID } from 'node:crypto';

import { insertEvents } from '@meterline/clickhouse';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CRONTAB } from '../src/tasks.ts';
import { evaluateUsageThresholds } from '../src/usage-thresholds.ts';
import { createHarness, seedBilling, usage } from './support.ts';
import type { Billing, Harness } from './support.ts';

let h: Harness;
let acme: Billing;
let globex: Billing;

// Both subscriptions run [1 Dec, 1 Jan); the plan's tokens charge has 10 free units.
const START = '2026-12-01T00:00:00.000Z';
const END = '2027-01-01T00:00:00.000Z';

beforeAll(async () => {
  h = await createHarness();
  acme = await seedBilling(h.t, 'ACME', { startedAt: START, anchorDay: 1, firstPeriodEnd: END });
  globex = await seedBilling(h.t, 'GLOBEX', {
    startedAt: START,
    anchorDay: 1,
    firstPeriodEnd: END,
  });
  h.setNow('2026-12-15T00:00:00Z');
});
afterAll(async () => {
  await h.close();
});

async function threshold(
  billing: Billing,
  rule:
    { kind: 'absolute'; value: string } | { kind: 'percent'; percent: string; allowance?: string },
  metric = 'tokens',
): Promise<string> {
  const { rows } = await h.t.admin.query<{ id: string }>(
    `INSERT INTO usage_thresholds (tenant_id, customer_id, metric_id, kind, value, percent, allowance)
     SELECT $1, $2, id, $4, $5, $6, $7 FROM metrics WHERE tenant_id = $1 AND code = $3
     RETURNING id`,
    [
      billing.tenantId,
      billing.customerId,
      metric,
      rule.kind,
      rule.kind === 'absolute' ? rule.value : null,
      rule.kind === 'percent' ? rule.percent : null,
      rule.kind === 'percent' ? (rule.allowance ?? null) : null,
    ],
  );
  return rows[0]?.id ?? '';
}

interface Message {
  type: string;
  data: Record<string, unknown>;
}

async function messages(billing: Billing): Promise<Message[]> {
  const { rows } = await h.t.admin.query<{ payload: Message }>(
    `SELECT payload FROM webhook_messages
     WHERE tenant_id = $1 AND type = 'usage.threshold_reached' ORDER BY created_at, id`,
    [billing.tenantId],
  );
  return rows.map((r) => r.payload);
}

const reachedIds = async (billing: Billing) =>
  (await messages(billing)).map((m) => m.data.id as string).sort();

describe('evaluate_usage_thresholds (ADR-027, FR-ALR-01)', () => {
  let over100: string;
  let pctOfFree: string;
  let over1000: string;
  let pctOfAllowance: string;

  it('runs every 5 minutes from the crontab', () => {
    expect(CRONTAB).toContain('*/5 * * * * evaluate_usage_thresholds ?max=1');
  });

  it('fires the thresholds the current period has reached, once, with the measurement', async () => {
    over100 = await threshold(acme, { kind: 'absolute', value: '100' });
    pctOfFree = await threshold(acme, { kind: 'percent', percent: '80' }); // 80 % of 10 = 8
    over1000 = await threshold(acme, { kind: 'absolute', value: '1000' });
    pctOfAllowance = await threshold(acme, { kind: 'percent', percent: '50', allowance: '1000' });
    await usage(h.ch.client, acme, [
      { at: '2026-11-30T23:59:59.999Z', tokens: 5000 }, // the previous period
      { at: '2026-12-02T00:00:00Z', tokens: 70 },
      { at: '2026-12-14T00:00:00Z', tokens: 50 },
      { at: '2026-12-16T00:00:00Z', tokens: 9000 }, // after now
    ]);

    const report = await evaluateUsageThresholds(h.deps);
    expect(report).toEqual({ checked: 4, reached: 2, failedTenants: 0 });
    expect(await reachedIds(acme)).toEqual([over100, pctOfFree].sort());
    const fired = (await messages(acme)).find((m) => m.data.id === pctOfFree);
    expect(fired).toEqual({
      type: 'usage.threshold_reached',
      timestamp: '2026-12-15T00:00:00.000Z',
      data: {
        id: pctOfFree,
        object: 'usage_threshold',
        customer_id: acme.customerId,
        customer_external_id: 'acme-prod',
        metric_code: 'tokens',
        kind: 'percent',
        percent: '80',
        allowance: '10',
        threshold: '8',
        quantity: '120',
        subscription_id: acme.subscriptionId,
        period_start: START,
        period_end: END,
      },
    });
    expect(await messages(globex)).toEqual([]);

    // Once per period: the next run finds them recorded and sends nothing.
    expect(await evaluateUsageThresholds(h.deps)).toEqual({
      checked: 2,
      reached: 0,
      failedTenants: 0,
    });
    expect((await messages(acme)).length).toBe(2);
  });

  it('fires the others when usage grows past them', async () => {
    h.setNow('2026-12-20T00:00:00Z');
    expect(await evaluateUsageThresholds(h.deps)).toMatchObject({ reached: 2 });
    expect(await reachedIds(acme)).toEqual([over100, pctOfFree, over1000, pctOfAllowance].sort());
  });

  it('starts over in the next period', async () => {
    await h.t.admin.query(
      `UPDATE subscriptions SET current_period_start = $2, current_period_end = '2027-02-01'
       WHERE id = $1`,
      [acme.subscriptionId, END],
    );
    h.setNow('2027-01-05T00:00:00Z');
    expect(await evaluateUsageThresholds(h.deps)).toMatchObject({ checked: 4, reached: 0 });
    await usage(h.ch.client, acme, [{ at: '2027-01-02T00:00:00Z', tokens: 101 }]);
    expect(await evaluateUsageThresholds(h.deps)).toMatchObject({ reached: 2 });
    const january = (await messages(acme)).filter((m) => m.data.period_start === END);
    expect(january.map((m) => m.data.id).sort()).toEqual([over100, pctOfFree].sort());
  });

  it('sends one webhook when two runs overlap', async () => {
    const id = await threshold(globex, { kind: 'absolute', value: '1' });
    await usage(h.ch.client, globex, [{ at: '2026-12-03T00:00:00Z', tokens: 2 }]);
    h.setNow('2026-12-21T00:00:00Z');
    const reports = await Promise.all([
      evaluateUsageThresholds(h.deps),
      evaluateUsageThresholds(h.deps),
    ]);
    expect(reports.reduce((sum, r) => sum + r.reached, 0)).toBe(1);
    expect(await reachedIds(globex)).toEqual([id]);
  });

  it('measures a metric the plan does not price with its latest version', async () => {
    const { rows } = await h.t.admin.query<{ id: string }>(
      `INSERT INTO metrics (tenant_id, code, name) VALUES ($1, 'calls', 'Calls') RETURNING id`,
      [globex.tenantId],
    );
    await h.t.admin.query(
      `INSERT INTO metric_versions (tenant_id, metric_id, version, aggregation)
       VALUES ($1, $2, 1, 'count')`,
      [globex.tenantId, rows[0]?.id],
    );
    const calls = await threshold(globex, { kind: 'absolute', value: '3' }, 'calls');
    // A percent threshold on it has no plan charge and no allowance: never evaluated.
    await threshold(globex, { kind: 'percent', percent: '10' }, 'calls');
    const call = (at: string) => ({
      tenantId: globex.tenantId,
      customerId: globex.customerId,
      code: 'calls',
      timestampMs: Date.parse(at),
      transactionId: `evt_${randomUUID()}`,
      properties: '{}',
      receivedAtMs: Date.parse(at),
      sourcePartition: 0,
      sourceOffset: 0n,
    });
    await insertEvents(
      h.ch.client,
      [call('2026-12-04T00:00:00Z'), call('2026-12-05T00:00:00Z')],
      `threshold-test:${randomUUID()}`,
    );
    expect(await evaluateUsageThresholds(h.deps)).toMatchObject({ checked: 1, reached: 0 });
    await insertEvents(
      h.ch.client,
      [call('2026-12-06T00:00:00Z')],
      `threshold-test:${randomUUID()}`,
    );
    expect(await evaluateUsageThresholds(h.deps)).toMatchObject({ checked: 1, reached: 1 });
    expect((await messages(globex)).at(-1)?.data).toMatchObject({
      id: calls,
      metric_code: 'calls',
      threshold: '3',
      quantity: '3',
    });
  });

  it('stops measuring a terminated subscription', async () => {
    const id = await threshold(globex, { kind: 'absolute', value: '2' });
    await h.t.admin.query(`UPDATE subscriptions SET status = 'terminated' WHERE id = $1`, [
      globex.subscriptionId,
    ]);
    expect(await evaluateUsageThresholds(h.deps)).toEqual({
      checked: 0,
      reached: 0,
      failedTenants: 0,
    });
    await h.t.admin.query(`UPDATE subscriptions SET status = 'active' WHERE id = $1`, [
      globex.subscriptionId,
    ]);
    expect(await evaluateUsageThresholds(h.deps)).toMatchObject({ reached: 1 });
    expect(await reachedIds(globex)).toContain(id);
  });
});

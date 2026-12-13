import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startApi } from './support.ts';
import type { ApiHarness, Tenant } from './support.ts';

let api: ApiHarness;
let a: Tenant;
let b: Tenant;

// The seed gives each tenant customer cust-1 on plan "Pro" with one charge on `tokens` (free units
// 0) and one absolute threshold of 1000 tokens that fired in November.
beforeAll(async () => {
  api = await startApi();
  a = await api.tenant('ACME');
  b = await api.tenant('GLOBEX');
});
afterAll(async () => {
  await api.close();
});

interface Threshold {
  id: string;
  object: 'usage_threshold';
  customer: { id: string; external_id: string };
  metric_code: string;
  kind: 'absolute' | 'percent';
  value: string | null;
  percent: string | null;
  allowance: string | null;
  trigger: string | null;
  last_reached: { period_start: string; threshold: string; quantity: string } | null;
}

const PATH = '/v1/customers/ext:cust-1/usage-thresholds';

function create(body: unknown, tenant: Tenant = a, path = PATH) {
  return api.request('POST', path, { token: tenant.adminKey, body });
}

async function list(tenant: Tenant = a): Promise<Threshold[]> {
  const res = await api.request('GET', PATH, { token: tenant.adminKey });
  expect(res.statusCode).toBe(200);
  return res.json<{ data: Threshold[] }>().data;
}

describe('usage thresholds API (ADR-027, FR-ALR-01)', () => {
  it('creates an absolute threshold and shows its trigger', async () => {
    const res = await create({ metric_code: 'tokens', kind: 'absolute', value: '2500000.5' });
    expect(res.statusCode).toBe(201);
    expect(res.json<Threshold>()).toMatchObject({
      object: 'usage_threshold',
      customer: { id: a.customerId, external_id: 'cust-1' },
      metric_code: 'tokens',
      kind: 'absolute',
      value: '2500000.5',
      percent: null,
      allowance: null,
      trigger: '2500000.5',
      last_reached: null,
    });
  });

  it('resolves a percent threshold against an explicit allowance or the plan’s free units', async () => {
    const explicit = await create({
      metric_code: 'tokens',
      kind: 'percent',
      percent: '80',
      allowance: '1000000',
    });
    expect(explicit.json<Threshold>()).toMatchObject({ trigger: '800000', allowance: '1000000' });

    // The seeded charge has no free units: nothing to take a percentage of yet.
    const fromPlan = await create({ metric_code: 'tokens', kind: 'percent', percent: '90' });
    expect(fromPlan.statusCode).toBe(201);
    expect(fromPlan.json<Threshold>()).toMatchObject({ allowance: null, trigger: null });
    await api.t.admin.query(`UPDATE charges SET free_units = 5000 WHERE tenant_id = $1`, [
      a.tenantId,
    ]);
    const listed = (await list()).find((t) => t.id === fromPlan.json<Threshold>().id);
    expect(listed?.trigger).toBe('4500');
    await api.t.admin.query(`UPDATE charges SET free_units = 0 WHERE tenant_id = $1`, [a.tenantId]);
  });

  it('lists the customer’s thresholds oldest first, with when each last fired', async () => {
    const all = await list();
    expect(all.length).toBe(4);
    expect(all[0]).toMatchObject({
      kind: 'absolute',
      trigger: '1000',
      last_reached: {
        period_start: '2026-11-01T00:00:00.000Z',
        threshold: '1000',
        quantity: '1200',
      },
    });
  });

  it('rejects unknown metrics, bad quantities and mixed kinds', async () => {
    const unknown = await create({ metric_code: 'nope', kind: 'absolute', value: '1' });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json<{ errors: { pointer: string }[] }>().errors[0]?.pointer).toBe(
      '/metric_code',
    );
    for (const body of [
      { metric_code: 'tokens', kind: 'absolute', value: '0' },
      { metric_code: 'tokens', kind: 'absolute', value: 10 },
      { metric_code: 'tokens', kind: 'absolute', value: '1', percent: '5' },
      { metric_code: 'tokens', kind: 'percent', percent: '0' },
      { metric_code: 'tokens', kind: 'percent', percent: '10000.5' },
      { metric_code: 'tokens', kind: 'percent', percent: '50', allowance: '0' },
      { metric_code: 'tokens', kind: 'daily', value: '1' },
    ]) {
      expect((await create(body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await list()).length).toBe(4);
  });

  it('allows at most 20 thresholds per customer', async () => {
    for (let i = (await list()).length; i < 20; i += 1) {
      const res = await create({ metric_code: 'tokens', kind: 'absolute', value: String(i + 1) });
      expect(res.statusCode).toBe(201);
    }
    const over = await create({ metric_code: 'tokens', kind: 'absolute', value: '99' });
    expect(over.statusCode).toBe(400);
    expect(over.json<{ detail: string }>().detail).toMatch(/at most 20/);
  });

  it('deletes a threshold and records the change in the audit log', async () => {
    const [first] = await list();
    const path = `${PATH}/${first?.id ?? ''}`;
    const res = await api.request('DELETE', path, { token: a.adminKey });
    expect(res.json()).toEqual({ id: first?.id, object: 'usage_threshold', deleted: true });
    expect((await api.request('DELETE', path, { token: a.adminKey })).statusCode).toBe(404);
    const audit = await api.request(
      'GET',
      `/v1/audit-log?target_type=usage_threshold&target_id=${first?.id ?? ''}`,
      { token: a.adminKey },
    );
    expect(audit.json<{ data: { action: string }[] }>().data.map((e) => e.action)).toEqual([
      'usage_threshold.deleted',
    ]);
  });

  it("never reaches another tenant's customer or threshold (FR-TEN-07)", async () => {
    const [theirs] = await list(b);
    const theirCustomer = `/v1/customers/${b.customerId}/usage-thresholds`;
    expect((await api.request('GET', theirCustomer, { token: a.adminKey })).statusCode).toBe(404);
    expect(
      (await create({ metric_code: 'tokens', kind: 'absolute', value: '5' }, a, theirCustomer))
        .statusCode,
    ).toBe(404);
    const theirThreshold = `${theirCustomer}/${theirs?.id ?? ''}`;
    expect((await api.request('DELETE', theirThreshold, { token: a.adminKey })).statusCode).toBe(
      404,
    );
    // A's own customer with B's threshold id: still not found, and B's threshold survives.
    const mixed = `${PATH}/${theirs?.id ?? ''}`;
    expect((await api.request('DELETE', mixed, { token: a.adminKey })).statusCode).toBe(404);
    expect((await list(b)).map((t) => t.id)).toEqual([theirs?.id]);
  });
});

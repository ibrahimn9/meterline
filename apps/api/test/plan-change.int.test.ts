import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startApi } from './support.ts';
import type { ApiHarness, Tenant } from './support.ts';

let api: ApiHarness;
let a: Tenant;
let b: Tenant;
let subscriptionId: string;

const DAY_MS = 86_400_000;

interface SubscriptionBody {
  id: string;
  plan: { code: string; version: number };
  status: string;
  current_period_start: string;
  current_period_end: string;
  next_plan: { code: string; name: string; version: number } | null;
}

const post = (url: string, token: string, body?: unknown) =>
  api.request('POST', url, { token, ...(body === undefined ? {} : { body }) });

/** A plan with one version and no charges, straight into the catalog. */
async function plan(tenant: Tenant, code: string, name: string, baseFee: string): Promise<void> {
  await api.t.admin.query(
    `WITH p AS (INSERT INTO plans (tenant_id, code, name) VALUES ($1, $2, $3) RETURNING id)
     INSERT INTO plan_versions (tenant_id, plan_id, version, base_fee)
     SELECT $1, p.id, 1, $4 FROM p`,
    [tenant.tenantId, code, name, baseFee],
  );
}

// A fresh customer on plan 'pro' whose current period started a day ago, so "now" is inside it.
beforeAll(async () => {
  api = await startApi();
  a = await api.tenant('ACME');
  b = await api.tenant('GLOBEX');
  await plan(a, 'scale', 'Scale', '50');
  await post('/v1/customers', a.adminKey, { external_id: 'changer' });
  const created = await post('/v1/subscriptions', a.adminKey, {
    customer: 'ext:changer',
    plan_code: 'pro',
  });
  subscriptionId = created.json<SubscriptionBody>().id;
  const dayAgo = new Date(Date.now() - DAY_MS);
  await api.t.admin.query(
    `UPDATE subscriptions SET started_at = $2, current_period_start = $2 WHERE id = $1`,
    [subscriptionId, dayAgo],
  );
});
afterAll(async () => {
  await api.close();
});

const change = (body: unknown, id = subscriptionId, token = a.adminKey) =>
  post(`/v1/subscriptions/${id}/change-plan`, token, body);

describe('POST /v1/subscriptions/{id}/change-plan (FR-SUB-06, ADR-029)', () => {
  it('refuses the plan it is already on, and plans that do not exist', async () => {
    const same = await change({ plan_code: 'pro' });
    expect(same.statusCode).toBe(400);
    expect((await change({ plan_code: 'nope' })).statusCode).toBe(404);
    expect((await change({ plan_code: 'scale', plan_version: 9 })).statusCode).toBe(404);
    expect((await change({ plan_code: 'scale', extra: 1 })).statusCode).toBe(400);
  });

  it('ends the current period now and queues its close after the grace window', async () => {
    const before = Date.now();
    const res = await change({ plan_code: 'scale' });
    expect(res.statusCode).toBe(202);
    const body = res.json<SubscriptionBody>();
    expect(body).toMatchObject({
      status: 'active',
      plan: { code: 'pro', version: 1 },
      next_plan: { code: 'scale', name: 'Scale', version: 1 },
    });
    const end = Date.parse(body.current_period_end);
    expect(end).toBeGreaterThanOrEqual(before);
    expect(end).toBeLessThanOrEqual(Date.now());

    const { rows } = await api.t.admin.query<{ key: string; run_at: Date }>(
      `SELECT key, run_at FROM graphile_worker._private_jobs WHERE key = $1`,
      [`${a.tenantId}:close:${subscriptionId}:${body.current_period_start}`],
    );
    // The seed tenant's grace is the default 24 h (BR-50).
    expect(rows[0]?.run_at.getTime()).toBe(end + DAY_MS);

    const audit = await api.request(
      'GET',
      `/v1/audit-log?target_type=subscription&target_id=${subscriptionId}`,
      { token: a.adminKey },
    );
    expect(audit.json<{ data: { action: string }[] }>().data[0]?.action).toBe(
      'subscription.plan_change_scheduled',
    );
  });

  it('refuses another change, a termination or an early close until that close', async () => {
    for (const res of [
      await change({ plan_code: 'pro' }),
      await post(`/v1/subscriptions/${subscriptionId}/terminate`, a.adminKey, { when: 'now' }),
      await post(`/v1/subscriptions/${subscriptionId}/close-period-now`, a.adminKey),
    ]) {
      expect(res.statusCode).toBe(409);
      expect(res.json<{ code: string }>().code).toBe('plan_change_pending');
    }
  });

  it('refuses subscriptions without a running period', async () => {
    // The seeded subscription of cust-1, terminated.
    const { rows } = await api.t.admin.query<{ id: string }>(
      `UPDATE subscriptions SET status = 'terminated', terminated_at = now()
       WHERE id = $1 RETURNING id`,
      [a.subscriptionId],
    );
    const terminated = await change({ plan_code: 'scale' }, rows[0]?.id);
    expect(terminated.json<{ code: string }>().code).toBe('subscription_terminated');
  });

  it("never reaches another tenant's subscription (FR-TEN-07)", async () => {
    expect((await change({ plan_code: 'scale' }, b.subscriptionId)).statusCode).toBe(404);
    expect((await change({ plan_code: 'scale' }, subscriptionId, b.adminKey)).statusCode).toBe(404);
    const theirs = await api.request('GET', `/v1/subscriptions/${b.subscriptionId}`, {
      token: b.adminKey,
    });
    expect(theirs.json<SubscriptionBody>().next_plan).toBeNull();
  });
});

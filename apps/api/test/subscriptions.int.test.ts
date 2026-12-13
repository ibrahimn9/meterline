import { billingQueue } from '@meterline/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startApi } from './support.ts';
import type { ApiHarness, Tenant } from './support.ts';

let api: ApiHarness;
let a: Tenant;
let b: Tenant;

// The seed gives every tenant plan 'pro' v1 and customer 'cust-1' with a live subscription.
beforeAll(async () => {
  api = await startApi();
  a = await api.tenant('ACME');
  b = await api.tenant('GLOBEX');
  for (const external_id of ['sub-now', 'sub-later', 'sub-cut', 'sub-archived']) {
    await post('/v1/customers', a.adminKey, { external_id });
  }
  await post('/v1/customers/ext:sub-archived/archive', a.adminKey);
});
afterAll(async () => {
  await api.close();
});

interface SubscriptionBody {
  id: string;
  customer: { id: string; external_id: string };
  plan: { code: string; name: string; version: number };
  status: string;
  started_at: string;
  anchor_day: number;
  current_period_start: string;
  current_period_end: string;
  terminate_at: string | null;
  terminated_at: string | null;
}

const post = (url: string, token: string, body?: unknown) =>
  api.request('POST', url, { token, ...(body === undefined ? {} : { body }) });

interface QueuedJob {
  task: string;
  key: string | null;
  queue: string | null;
  run_at: Date;
  payload: Record<string, unknown>;
}

async function jobsFor(subscriptionId: string): Promise<QueuedJob[]> {
  const { rows } = await api.t.admin.query<QueuedJob>(
    `SELECT t.identifier AS task, j.key, q.queue_name AS queue, j.run_at, j.payload
     FROM graphile_worker._private_jobs j
     JOIN graphile_worker._private_tasks t ON t.id = j.task_id
     LEFT JOIN graphile_worker._private_job_queues q ON q.id = j.job_queue_id
     WHERE j.payload->>'subscriptionId' = $1 ORDER BY j.id`,
    [subscriptionId],
  );
  return rows;
}

const HOUR = 3_600_000;

/** Webhook messages about an object, oldest first (LLD 5 §B.1). */
async function messageTypes(objectId: string): Promise<string[]> {
  const { rows } = await api.t.admin.query<{ type: string }>(
    `SELECT type FROM webhook_messages WHERE payload -> 'data' ->> 'id' = $1 ORDER BY id`,
    [objectId],
  );
  return rows.map((r) => r.type);
}

describe('POST /v1/subscriptions (FR-SUB-01..03)', () => {
  it('starts now: active, anchored on today (UTC), first period up to the next anchor', async () => {
    const before = Date.now();
    const res = await post('/v1/subscriptions', a.adminKey, {
      customer: 'ext:sub-now',
      plan_code: 'pro',
    });
    expect(res.statusCode).toBe(201);
    const sub = res.json<SubscriptionBody>();
    const started = Date.parse(sub.started_at);
    expect(started).toBeGreaterThanOrEqual(before);
    expect(sub).toMatchObject({
      customer: { external_id: 'sub-now' },
      plan: { code: 'pro', name: 'Pro', version: 1 },
      status: 'active',
      anchor_day: new Date(started).getUTCDate(),
      current_period_start: sub.started_at,
      terminate_at: null,
    });
    const end = new Date(sub.current_period_end);
    expect(end.getUTCHours() + end.getUTCMinutes() + end.getUTCSeconds()).toBe(0);
    expect(end.getTime() - started).toBeLessThanOrEqual(31 * 24 * HOUR);
    const { rows } = await api.t.admin.query(
      `SELECT 1 FROM audit_log WHERE action = 'subscription.created' AND target_id = $1`,
      [sub.id],
    );
    expect(rows).toHaveLength(1);
    expect(await messageTypes(sub.id)).toEqual(['subscription.started']);
  });

  it('starts later: pending until its start', async () => {
    const start = new Date(Date.now() + 3 * 24 * HOUR).toISOString();
    const res = await post('/v1/subscriptions', a.adminKey, {
      customer: 'ext:sub-later',
      plan_code: 'pro',
      plan_version: 1,
      start,
    });
    expect(res.statusCode).toBe(201);
    expect(res.json<SubscriptionBody>()).toMatchObject({ status: 'pending', started_at: start });
    // Started when the worker activates it, not now.
    expect(await messageTypes(res.json<SubscriptionBody>().id)).toEqual([]);
  });

  it('refuses a second live subscription, an archived customer, a past start and unknown plans', async () => {
    const cases: [unknown, number, string][] = [
      [{ customer: 'ext:sub-now', plan_code: 'pro' }, 409, 'subscription_exists'],
      [{ customer: 'ext:sub-archived', plan_code: 'pro' }, 409, 'customer_archived'],
      [{ customer: 'ext:nobody', plan_code: 'pro' }, 404, 'not_found'],
      [{ customer: 'ext:sub-cut', plan_code: 'nothing' }, 404, 'not_found'],
      [{ customer: 'ext:sub-cut', plan_code: 'pro', plan_version: 7 }, 404, 'not_found'],
      [
        {
          customer: 'ext:sub-cut',
          plan_code: 'pro',
          start: new Date(Date.now() - HOUR).toISOString(),
        },
        400,
        'invalid_request',
      ],
      [{ customer: 'ext:sub-cut', plan_code: 'pro', start: 'tomorrow' }, 400, 'invalid_request'],
    ];
    for (const [body, status, code] of cases) {
      const res = await post('/v1/subscriptions', a.adminKey, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(status);
      expect(res.json<{ code: string }>().code).toBe(code);
    }
  });

  it("isolation: tenant B cannot subscribe tenant A's customer (FR-TEN-07)", async () => {
    const res = await post('/v1/subscriptions', b.adminKey, {
      customer: 'ext:sub-cut',
      plan_code: 'pro',
    });
    expect(res.statusCode).toBe(404);
  });
});

async function subscriptionOf(externalId: string): Promise<SubscriptionBody> {
  const { rows } = await api.t.admin.query<{ id: string }>(
    `SELECT s.id FROM subscriptions s JOIN customers c ON c.id = s.customer_id
     WHERE c.tenant_id = $1 AND c.external_id = $2 ORDER BY s.created_at DESC LIMIT 1`,
    [a.tenantId, externalId],
  );
  const res = await api.request('GET', `/v1/subscriptions/${rows[0]?.id ?? ''}`, {
    token: a.adminKey,
  });
  expect(res.statusCode).toBe(200);
  return res.json<SubscriptionBody>();
}

describe('POST /v1/subscriptions/{id}/terminate (FR-SUB-04, LLD 4 §4.3)', () => {
  it('at period end: terminating, the period runs out', async () => {
    const sub = await subscriptionOf('sub-now');
    const res = await post(`/v1/subscriptions/${sub.id}/terminate`, a.adminKey, {
      when: 'period_end',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<SubscriptionBody>()).toMatchObject({
      status: 'terminating',
      terminate_at: sub.current_period_end,
      current_period_end: sub.current_period_end,
    });
    expect(await jobsFor(sub.id)).toEqual([]);
  });

  it('now: ends the period at once and queues its final close after the grace window', async () => {
    const sub = await subscriptionOf('sub-now');
    const before = Date.now();
    const res = await post(`/v1/subscriptions/${sub.id}/terminate`, a.adminKey, { when: 'now' });
    expect(res.statusCode).toBe(200);
    const after = res.json<SubscriptionBody>();
    expect(after.status).toBe('terminated');
    expect(after.current_period_end).toBe(after.terminated_at);
    const end = Date.parse(after.current_period_end);
    expect(end).toBeGreaterThanOrEqual(before);

    const jobs = await jobsFor(sub.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      task: 'close_period',
      key: `${a.tenantId}:close:${sub.id}:${sub.current_period_start}`,
      // ADR-025: the subscription's shard of the tenant's billing queues.
      queue: billingQueue(a.tenantId, sub.id),
      payload: {
        tenantId: a.tenantId,
        subscriptionId: sub.id,
        periodStart: sub.current_period_start,
      },
    });
    // The seed tenant's grace window is the default 24 h (BR-50).
    expect(jobs[0]?.run_at.getTime()).toBe(end + 24 * HOUR);
    expect(await messageTypes(sub.id)).toEqual(['subscription.started', 'subscription.terminated']);

    const again = await post(`/v1/subscriptions/${sub.id}/terminate`, a.adminKey, { when: 'now' });
    expect(again.statusCode).toBe(409);
    expect(again.json<{ code: string }>().code).toBe('subscription_terminated');
  });

  it('now, before a pending subscription starts: terminated with nothing to bill', async () => {
    const sub = await subscriptionOf('sub-later');
    const res = await post(`/v1/subscriptions/${sub.id}/terminate`, a.adminKey, { when: 'now' });
    expect(res.statusCode).toBe(200);
    expect(res.json<SubscriptionBody>()).toMatchObject({
      status: 'terminated',
      current_period_start: sub.current_period_start,
      current_period_end: sub.current_period_end,
    });
    expect(await jobsFor(sub.id)).toEqual([]);
  });

  it('refuses an unknown when with 400', async () => {
    const sub = await subscriptionOf('sub-later');
    const res = await post(`/v1/subscriptions/${sub.id}/terminate`, a.adminKey, {
      when: 'tomorrow',
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('POST /v1/subscriptions/{id}/close-period-now (FR-SUB-07)', () => {
  it('cuts the period at now and queues its close to run now with grace 0', async () => {
    const created = await post('/v1/subscriptions', a.adminKey, {
      customer: 'ext:sub-cut',
      plan_code: 'pro',
    });
    const sub = created.json<SubscriptionBody>();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const res = await post(`/v1/subscriptions/${sub.id}/close-period-now`, a.adminKey);
    expect(res.statusCode).toBe(202);
    const after = res.json<SubscriptionBody>();
    expect(after.status).toBe('active');
    const end = Date.parse(after.current_period_end);
    expect(end).toBeLessThan(Date.parse(sub.current_period_end));
    const jobs = await jobsFor(sub.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.payload).toEqual({
      tenantId: a.tenantId,
      subscriptionId: sub.id,
      periodStart: sub.current_period_start,
      graceHours: 0,
    });
    expect(jobs[0]?.run_at.getTime()).toBe(end);
  });

  it('refuses a pending or terminated subscription with 409', async () => {
    await post('/v1/customers', a.adminKey, { external_id: 'sub-future' });
    const pending = (
      await post('/v1/subscriptions', a.adminKey, {
        customer: 'ext:sub-future',
        plan_code: 'pro',
        start: new Date(Date.now() + 24 * HOUR).toISOString(),
      })
    ).json<SubscriptionBody>();
    const res = await post(`/v1/subscriptions/${pending.id}/close-period-now`, a.adminKey);
    expect(res.statusCode).toBe(409);
    expect(res.json<{ code: string }>().code).toBe('subscription_not_active');
    const terminated = await subscriptionOf('sub-now');
    expect(
      (await post(`/v1/subscriptions/${terminated.id}/close-period-now`, a.adminKey)).statusCode,
    ).toBe(409);
  });
});

describe('isolation (FR-TEN-07)', () => {
  it("tenant B's key on tenant A's subscription id is 404 everywhere", async () => {
    const sub = await subscriptionOf('sub-cut');
    expect(
      (await api.request('GET', `/v1/subscriptions/${sub.id}`, { token: b.adminKey })).statusCode,
    ).toBe(404);
    expect(
      (await post(`/v1/subscriptions/${sub.id}/terminate`, b.adminKey, { when: 'now' })).statusCode,
    ).toBe(404);
    expect(
      (await post(`/v1/subscriptions/${sub.id}/close-period-now`, b.adminKey)).statusCode,
    ).toBe(404);
    expect(
      (await api.request('GET', '/v1/subscriptions/not-a-uuid', { token: a.adminKey })).statusCode,
    ).toBe(404);
  });
});

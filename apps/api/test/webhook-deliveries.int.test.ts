import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startApi } from './support.ts';
import type { ApiHarness, Tenant } from './support.ts';

let api: ApiHarness;
let a: Tenant;
let b: Tenant;
let endpointId: string;
let otherEndpointId: string;
let deadId: string;
let okId: string;

interface DeliveryBody {
  id: string;
  webhook_id: string;
  type: string;
  endpoint: { id: string; url: string };
  status: string;
  attempt_count: number;
  request: { body: string };
  attempts: { status_code: number | null; error: string | null }[];
}

function call(method: 'GET' | 'POST' | 'PATCH', url: string, body?: unknown, token = a.adminKey) {
  return api.request(method, url, { token, ...(body === undefined ? {} : { body }) });
}

async function ping(endpoint: string): Promise<string> {
  const res = await call('POST', `/v1/webhook-endpoints/${endpoint}/test`);
  return res.json<{ delivery_id: string }>().delivery_id;
}

beforeAll(async () => {
  api = await startApi();
  a = await api.tenant('ACME');
  b = await api.tenant('GLOBEX');
  const create = async (url: string) =>
    (await call('POST', '/v1/webhook-endpoints', { url, event_types: ['invoice.paid'] })).json<{
      id: string;
    }>().id;
  endpointId = await create('https://hooks.acme.example/one');
  otherEndpointId = await create('https://hooks.acme.example/two');
  okId = await ping(otherEndpointId);
  deadId = await ping(endpointId);
  // As the worker leaves it after the 10th failed attempt (LLD 5 §B.4).
  await api.t.admin.query(
    `UPDATE webhook_deliveries SET status = 'dead_lettered', attempt_count = 10,
       next_attempt_at = NULL, last_status_code = 503 WHERE id = $1`,
    [deadId],
  );
  await api.t.admin.query(
    `INSERT INTO webhook_attempts (tenant_id, delivery_id, attempted_at, duration_ms, status_code,
                                   error, response_snippet)
     SELECT $1, $2, now() - (10 - n) * interval '1 hour', 100 + n, 503, NULL, 'busy'
       FROM generate_series(1, 10) AS n`,
    [a.tenantId, deadId],
  );
});
afterAll(async () => {
  await api.close();
});

describe('GET /v1/webhook-deliveries (FR-WHK-05/06)', () => {
  it('lists deliveries newest first, with the request body and every attempt', async () => {
    const res = await call('GET', '/v1/webhook-deliveries');
    expect(res.statusCode).toBe(200);
    const { data } = res.json<{ data: DeliveryBody[] }>();
    // The seed's own delivery is older than both.
    expect(data.map((d) => d.id).slice(0, 2)).toEqual([deadId, okId]);
    expect(data).toHaveLength(3);
    expect(data[0]).toMatchObject({
      type: 'ping',
      endpoint: { id: endpointId, url: 'https://hooks.acme.example/one' },
      status: 'dead_lettered',
      attempt_count: 10,
    });
    expect(data[0]?.webhook_id).toMatch(/^msg_/);
    expect(JSON.parse(data[0]?.request.body ?? '')).toMatchObject({
      type: 'ping',
      data: { endpoint_id: endpointId },
    });
    expect(data[0]?.attempts).toHaveLength(10);
    expect(data[0]?.attempts[0]).toMatchObject({ status_code: 503, error: null });
  });

  it('filters the dead-letter list and by endpoint, and pages', async () => {
    const dead = await call('GET', '/v1/webhook-deliveries?status=dead_lettered');
    expect(dead.json<{ data: DeliveryBody[] }>().data.map((d) => d.id)).toEqual([deadId]);
    const byEndpoint = await call('GET', `/v1/webhook-deliveries?endpoint=${otherEndpointId}`);
    expect(byEndpoint.json<{ data: DeliveryBody[] }>().data.map((d) => d.id)).toEqual([okId]);
    const first = await call('GET', '/v1/webhook-deliveries?limit=1');
    const page = first.json<{ data: DeliveryBody[]; next_cursor: string }>();
    expect(page.data.map((d) => d.id)).toEqual([deadId]);
    const second = await call(
      'GET',
      `/v1/webhook-deliveries?limit=1&cursor=${encodeURIComponent(page.next_cursor)}`,
    );
    const next = second.json<{ data: DeliveryBody[]; next_cursor: string | null }>();
    expect(next.data.map((d) => d.id)).toEqual([okId]);
    expect(next.next_cursor).not.toBeNull();
    expect((await call('GET', '/v1/webhook-deliveries?status=lost')).statusCode).toBe(400);
    expect((await call('GET', '/v1/webhook-deliveries?endpoint=x')).statusCode).toBe(400);
  });
});

describe('POST /v1/webhook-deliveries/{id}/redeliver (FR-WHK-06)', () => {
  it('queues the delivery again now and keeps its attempt count', async () => {
    const before = Date.now();
    const res = await call('POST', `/v1/webhook-deliveries/${deadId}/redeliver`);
    expect(res.statusCode).toBe(200);
    expect(res.json<DeliveryBody>()).toMatchObject({ status: 'pending', attempt_count: 10 });
    const { rows } = await api.t.admin.query<{ run_at: Date }>(
      'SELECT run_at FROM graphile_worker._private_jobs WHERE key = $1',
      [`${a.tenantId}:wh:${deadId}`],
    );
    expect(rows[0]?.run_at.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(rows[0]?.run_at.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    const audit = await api.t.admin.query(`SELECT action FROM audit_log WHERE target_id = $1`, [
      deadId,
    ]);
    expect(audit.rows).toEqual([{ action: 'webhook_delivery.redelivered' }]);
  });

  it('refuses a delivery whose endpoint is disabled', async () => {
    await call('PATCH', `/v1/webhook-endpoints/${otherEndpointId}`, { enabled: false });
    const res = await call('POST', `/v1/webhook-deliveries/${okId}/redeliver`);
    expect(res.statusCode).toBe(409);
    expect(res.json<{ code: string }>().code).toBe('endpoint_disabled');
  });
});

describe('isolation (FR-TEN-07)', () => {
  it("tenant B sees none of tenant A's deliveries and cannot redeliver them", async () => {
    const list = await call('GET', '/v1/webhook-deliveries', undefined, b.adminKey);
    const ids = list.json<{ data: DeliveryBody[] }>().data.map((d) => d.id);
    expect(ids).not.toContain(deadId);
    expect(ids).not.toContain(okId);
    const res = await call(
      'POST',
      `/v1/webhook-deliveries/${deadId}/redeliver`,
      undefined,
      b.adminKey,
    );
    expect(res.statusCode).toBe(404);
    expect((await call('POST', '/v1/webhook-deliveries/nope/redeliver')).statusCode).toBe(404);
  });
});

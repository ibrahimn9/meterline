import { randomUUID } from 'node:crypto';

import { insertEvents } from '@meterline/clickhouse';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startApi } from './support.ts';
import type { ApiHarness, Tenant } from './support.ts';

let api: ApiHarness;
let a: Tenant;
let b: Tenant;

// The seed gives every tenant customer 'cust-1' and metric 'tokens' v1 = sum(tokens).
beforeAll(async () => {
  api = await startApi();
  a = await api.tenant('ACME');
  b = await api.tenant('GLOBEX');
  await api.t.admin.query(
    `INSERT INTO metric_versions (tenant_id, metric_id, version, aggregation, property, filters)
     SELECT tenant_id, metric_id, 2, 'sum', 'tokens', '[{"property":"model","op":"eq","values":["large"]}]'
     FROM metric_versions WHERE tenant_id = $1 AND version = 1`,
    [a.tenantId],
  );
  await events(a, [
    { at: '2026-11-01T10:00:00Z', properties: '{"tokens":100,"model":"large"}' },
    { at: '2026-11-01T23:59:59.999Z', properties: '{"tokens":0.5,"model":"small"}' },
    { at: '2026-11-03T00:00:00Z', properties: '{"tokens":"12","model":"large"}' },
    { at: '2026-11-03T08:00:00Z', properties: '{"tokens":1e2,"model":"large"}' },
    // Outside the range [2026-11-01, 2026-11-04).
    { at: '2026-11-04T00:00:00Z', properties: '{"tokens":999,"model":"large"}' },
  ]);
  await events(b, [{ at: '2026-11-01T10:00:00Z', properties: '{"tokens":7777,"model":"large"}' }]);
});
afterAll(async () => {
  await api.close();
});

async function events(tenant: Tenant, rows: { at: string; properties: string }[]) {
  await insertEvents(
    api.ch.client,
    rows.map((r) => ({
      tenantId: tenant.tenantId,
      customerId: tenant.customerId,
      code: 'tokens',
      timestampMs: Date.parse(r.at),
      transactionId: `evt_${randomUUID()}`,
      properties: r.properties,
      receivedAtMs: Date.parse(r.at),
      sourcePartition: 0,
      sourceOffset: 0n,
    })),
    `usage-test:${randomUUID()}`,
  );
}

function get(url: string, token: string) {
  return api.request('GET', url, { token });
}

const RANGE = 'from=2026-11-01&to=2026-11-04';

interface DailyBody {
  customer: { id: string; external_id: string };
  metric: { code: string; version: number; aggregation: string };
  from: string;
  to: string;
  data: { day: string; quantity: string }[];
}

describe('GET /v1/customers/{id}/usage/daily (FR-USG-03)', () => {
  it('returns every day of the range with the current version, by external id', async () => {
    const res = await get(
      `/v1/customers/ext:cust-1/usage/daily?metric=tokens&${RANGE}`,
      a.adminKey,
    );
    expect(res.statusCode).toBe(200);
    expect(res.json<DailyBody>()).toEqual({
      customer: { id: a.customerId, external_id: 'cust-1' },
      metric: { code: 'tokens', version: 2, aggregation: 'sum' },
      from: '2026-11-01T00:00:00.000Z',
      to: '2026-11-04T00:00:00.000Z',
      data: [
        { day: '2026-11-01', quantity: '100' },
        { day: '2026-11-02', quantity: '0' },
        { day: '2026-11-03', quantity: '100' },
      ],
    });
  });

  it('uses an older version on request, by customer id', async () => {
    const res = await get(
      `/v1/customers/${a.customerId}/usage/daily?metric=tokens&metric_version=1&${RANGE}`,
      a.adminKey,
    );
    expect(res.statusCode).toBe(200);
    const body = res.json<DailyBody>();
    expect(body.metric.version).toBe(1);
    expect(body.data.map((d) => d.quantity)).toEqual(['100.5', '0', '100']);
  });

  it('answers 404 for an unknown customer, metric or version', async () => {
    const unknown = [
      `/v1/customers/ext:nobody/usage/daily?metric=tokens`,
      `/v1/customers/${randomUUID()}/usage/daily?metric=tokens`,
      `/v1/customers/not-a-ref/usage/daily?metric=tokens`,
      `/v1/customers/ext:cust-1/usage/daily?metric=nothing`,
      `/v1/customers/ext:cust-1/usage/daily?metric=tokens&metric_version=3`,
    ];
    for (const url of unknown) {
      const res = await get(url, a.adminKey);
      expect(res.statusCode, url).toBe(404);
      expect(res.json<{ code: string }>().code).toBe('not_found');
    }
  });

  it('refuses a malformed query with 400 and a pointer', async () => {
    const cases: [string, string][] = [
      ['/v1/customers/ext:cust-1/usage/daily', '/metric'],
      ['/v1/customers/ext:cust-1/usage/daily?metric=Tokens!', '/metric'],
      ['/v1/customers/ext:cust-1/usage/daily?metric=tokens&metric_version=0', '/metric_version'],
      ['/v1/customers/ext:cust-1/usage/daily?metric=tokens&from=2026-11-31', '/from'],
      ['/v1/customers/ext:cust-1/usage/daily?metric=tokens&from=2025-01-01&to=2026-11-01', '/from'],
    ];
    for (const [url, pointer] of cases) {
      const res = await get(url, a.adminKey);
      expect(res.statusCode, url).toBe(400);
      const body = res.json<{ code: string; errors: { pointer: string }[] }>();
      expect(body.code).toBe('invalid_request');
      expect(body.errors[0]?.pointer).toBe(pointer);
    }
  });

  it("isolation: tenant A's key on tenant B's customer id is 404 (FR-TEN-07)", async () => {
    const res = await get(
      `/v1/customers/${b.customerId}/usage/daily?metric=tokens&${RANGE}`,
      a.adminKey,
    );
    expect(res.statusCode).toBe(404);
  });

  it("isolation: the same external id in tenant B shows only tenant B's events", async () => {
    const res = await get(
      `/v1/customers/ext:cust-1/usage/daily?metric=tokens&${RANGE}`,
      b.adminKey,
    );
    expect(res.statusCode).toBe(200);
    const body = res.json<DailyBody>();
    expect(body.customer.id).toBe(b.customerId);
    expect(body.data.map((d) => d.quantity)).toEqual(['7777', '0', '0']);
  });

  it('refuses an ingest key with 403 and no key with 401', async () => {
    const ingest = `ml_ingest_${randomUUID()}`;
    await api.addKey(a.tenantId, 'ingest', ingest);
    const url = `/v1/customers/ext:cust-1/usage/daily?metric=tokens`;
    expect((await get(url, ingest)).statusCode).toBe(403);
    expect((await api.request('GET', url)).statusCode).toBe(401);
  });
});

interface BreakdownBody {
  group_by: string;
  groups: { value: string; quantity: string; matched_events: number; ignored_events: number }[];
  other: unknown;
}

describe('GET /v1/customers/{id}/usage/breakdown (FR-USG-04)', () => {
  it('groups by one property, largest first, with ignored values counted', async () => {
    const res = await get(
      `/v1/customers/ext:cust-1/usage/breakdown?metric=tokens&metric_version=1&group_by=model&${RANGE}`,
      a.adminKey,
    );
    expect(res.statusCode).toBe(200);
    const body = res.json<BreakdownBody>();
    expect(body.group_by).toBe('model');
    expect(body.groups).toEqual([
      { value: 'large', quantity: '200', matched_events: 3, ignored_events: 1 },
      { value: 'small', quantity: '0.5', matched_events: 1, ignored_events: 0 },
    ]);
    expect(body.other).toBeNull();
  });

  it('applies the version filters before grouping', async () => {
    const res = await get(
      `/v1/customers/ext:cust-1/usage/breakdown?metric=tokens&group_by=model&${RANGE}`,
      a.adminKey,
    );
    expect(res.json<BreakdownBody>().groups.map((g) => g.value)).toEqual(['large']);
  });

  it('refuses a missing or invalid group_by with 400', async () => {
    for (const query of ['', '&group_by=', '&group_by=a.b']) {
      const res = await get(
        `/v1/customers/ext:cust-1/usage/breakdown?metric=tokens${query}`,
        a.adminKey,
      );
      expect(res.statusCode, query).toBe(400);
    }
  });

  it("isolation: tenant B's key on tenant A's customer id is 404 (FR-TEN-07)", async () => {
    const res = await get(
      `/v1/customers/${a.customerId}/usage/breakdown?metric=tokens&group_by=model`,
      b.adminKey,
    );
    expect(res.statusCode).toBe(404);
  });
});

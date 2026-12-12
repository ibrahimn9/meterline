import { randomUUID } from 'node:crypto';

import { insertEvents } from '@meterline/clickhouse';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startApi } from './support.ts';
import type { ApiHarness, Tenant } from './support.ts';

let api: ApiHarness;
let a: Tenant;
let b: Tenant;

beforeAll(async () => {
  api = await startApi();
  a = await api.tenant('ACME');
  b = await api.tenant('GLOBEX');
});
afterAll(async () => {
  await api.close();
});

interface MetricBody {
  id: string;
  code: string;
  name: string;
  current_version: { version: number; aggregation: string; property: string | null };
  versions: { version: number; aggregation: string; property: string | null; filters: unknown[] }[];
}

const llmTokens = {
  code: 'llm_tokens',
  name: 'LLM tokens',
  aggregation: 'sum',
  property: 'tokens',
  filters: [{ property: 'model', op: 'in', values: ['large', 'xl'] }],
};

function post(url: string, token: string, body: unknown, headers: Record<string, string> = {}) {
  return api.request('POST', url, { token, body, headers });
}

describe('POST /v1/metrics (FR-MET-01..03)', () => {
  it('creates a metric with version 1 and reads it back', async () => {
    const res = await post('/v1/metrics', a.adminKey, llmTokens);
    expect(res.statusCode).toBe(201);
    const created = res.json<MetricBody>();
    expect(created).toMatchObject({
      code: 'llm_tokens',
      name: 'LLM tokens',
      current_version: { version: 1, aggregation: 'sum', property: 'tokens' },
      versions: [
        {
          version: 1,
          aggregation: 'sum',
          property: 'tokens',
          filters: [{ property: 'model', op: 'in', values: ['large', 'xl'] }],
        },
      ],
    });
    const read = await api.request('GET', '/v1/metrics/llm_tokens', { token: a.adminKey });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual(created);
  });

  it('creates a count metric without a property', async () => {
    const res = await post('/v1/metrics', a.adminKey, {
      code: 'api_calls',
      name: 'API calls',
      aggregation: 'count',
    });
    expect(res.statusCode).toBe(201);
    expect(res.json<MetricBody>().current_version).toMatchObject({
      aggregation: 'count',
      property: null,
    });
  });

  it.each([
    ['count with a property', { aggregation: 'count', property: 'tokens' }, '/property'],
    ['sum without a property', { aggregation: 'sum', property: null }, '/property'],
    ['an invalid code', { code: 'LLM-Tokens' }, '/code'],
    [
      'a number as a filter value',
      { filters: [{ property: 'm', op: 'eq', values: [1] }] },
      '/filters/0/values/0',
    ],
    [
      'eq with two values',
      { filters: [{ property: 'm', op: 'eq', values: ['a', 'b'] }] },
      '/filters/0/values',
    ],
    ['an unknown field', { unit: 'tokens' }, ''],
  ])('refuses %s with 400 and a pointer', async (_, change, pointer) => {
    const res = await post('/v1/metrics', a.adminKey, { ...llmTokens, code: 'bad_one', ...change });
    expect(res.statusCode).toBe(400);
    const body = res.json<{ code: string; errors: { pointer: string }[] }>();
    expect(body.code).toBe('invalid_request');
    expect(body.errors.map((e) => e.pointer)).toContain(pointer);
  });

  it('refuses a duplicate code with 409', async () => {
    const res = await post('/v1/metrics', a.adminKey, { ...llmTokens, code: 'dup_metric' });
    expect(res.statusCode).toBe(201);
    const again = await post('/v1/metrics', a.adminKey, { ...llmTokens, code: 'dup_metric' });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ code: 'already_exists' });
  });

  it('refuses invalid JSON and an oversized body', async () => {
    expect((await post('/v1/metrics', a.adminKey, '{"code":')).statusCode).toBe(400);
    const huge = { ...llmTokens, name: 'x'.repeat(300 * 1024) };
    const res = await post('/v1/metrics', a.adminKey, huge);
    expect(res.statusCode).toBe(413);
    expect(res.json()).toMatchObject({ code: 'payload_too_large' });
  });
});

describe('Idempotency-Key (LLD 6 §1)', () => {
  it('replays the first response for the same request and creates once', async () => {
    const body = { ...llmTokens, code: 'idem_metric' };
    const headers = { 'idempotency-key': 'create-idem-metric' };
    const first = await post('/v1/metrics', a.adminKey, body, headers);
    const second = await post('/v1/metrics', a.adminKey, body, headers);
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    expect(second.json()).toEqual(first.json());
    const metric = await api.request('GET', '/v1/metrics/idem_metric', { token: a.adminKey });
    expect(metric.json<MetricBody>().versions).toHaveLength(1);
  });

  it('refuses the same key with a different body or endpoint with 422', async () => {
    const headers = { 'idempotency-key': 'reused-key' };
    await post('/v1/metrics', a.adminKey, { ...llmTokens, code: 'reuse_a' }, headers);
    const other = await post('/v1/metrics', a.adminKey, { ...llmTokens, code: 'reuse_b' }, headers);
    expect(other.statusCode).toBe(422);
    expect(other.json()).toMatchObject({ code: 'idempotency_key_reused' });
    const elsewhere = await post(
      '/v1/metrics/reuse_a/versions',
      a.adminKey,
      { aggregation: 'count' },
      headers,
    );
    expect(elsewhere.statusCode).toBe(422);
  });

  it('does not store a failed request: the key can be used again', async () => {
    const headers = { 'idempotency-key': 'after-conflict' };
    await post('/v1/metrics', a.adminKey, { ...llmTokens, code: 'taken_code' });
    const conflict = await post(
      '/v1/metrics',
      a.adminKey,
      { ...llmTokens, code: 'taken_code' },
      headers,
    );
    expect(conflict.statusCode).toBe(409);
    const retry = await post(
      '/v1/metrics',
      a.adminKey,
      { ...llmTokens, code: 'taken_code' },
      headers,
    );
    expect(retry.statusCode).toBe(409);
    expect(retry.headers['idempotent-replayed']).toBeUndefined();
  });
});

describe('POST /v1/metrics/{code}/versions (FR-MET-05, BR-20)', () => {
  it('adds version 2 and keeps version 1 unchanged', async () => {
    await post('/v1/metrics', a.adminKey, { ...llmTokens, code: 'versioned' });
    const res = await post('/v1/metrics/versioned/versions', a.adminKey, {
      aggregation: 'max',
      property: 'tokens',
    });
    expect(res.statusCode).toBe(201);
    const body = res.json<MetricBody>();
    expect(body.current_version).toMatchObject({ version: 2, aggregation: 'max' });
    expect(body.versions.map((v) => [v.version, v.aggregation, v.filters.length])).toEqual([
      [1, 'sum', 1],
      [2, 'max', 0],
    ]);
  });

  it('numbers concurrent new versions consecutively', async () => {
    await post('/v1/metrics', a.adminKey, { ...llmTokens, code: 'raced' });
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        post('/v1/metrics/raced/versions', a.adminKey, { aggregation: 'count' }),
      ),
    );
    expect(results.map((r) => r.statusCode)).toEqual([201, 201, 201, 201, 201]);
    const metric = await api.request('GET', '/v1/metrics/raced', { token: a.adminKey });
    expect(metric.json<MetricBody>().versions.map((v) => v.version)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('answers 404 for an unknown code', async () => {
    const res = await post('/v1/metrics/nothing/versions', a.adminKey, { aggregation: 'count' });
    expect(res.statusCode).toBe(404);
  });
});

describe('GET /v1/metrics (pagination, LLD 6 §1)', () => {
  it('pages by code with an opaque cursor', async () => {
    const t = await api.tenant('PAGER');
    for (const code of ['m_c', 'm_a', 'm_b']) {
      await post('/v1/metrics', t.adminKey, { code, name: code, aggregation: 'count' });
    }
    const first = await api.request('GET', '/v1/metrics?limit=2', { token: t.adminKey });
    const page1 = first.json<{ data: MetricBody[]; next_cursor: string | null }>();
    // The seeded tenant already has the metric "tokens".
    expect(page1.data.map((m) => m.code)).toEqual(['m_a', 'm_b']);
    expect(page1.next_cursor).not.toBeNull();
    const second = await api.request(
      'GET',
      `/v1/metrics?limit=2&cursor=${encodeURIComponent(page1.next_cursor ?? '')}`,
      { token: t.adminKey },
    );
    const page2 = second.json<{ data: MetricBody[]; next_cursor: string | null }>();
    expect(page2.data.map((m) => m.code)).toEqual(['m_c', 'tokens']);
    expect(page2.next_cursor).toBeNull();
  });

  it.each(['limit=0', 'limit=201', 'limit=abc', 'cursor=not-a-cursor'])(
    'refuses %s with 400',
    async (query) => {
      const res = await api.request('GET', `/v1/metrics?${query}`, { token: a.adminKey });
      expect(res.statusCode).toBe(400);
    },
  );
});

describe('isolation (FR-TEN-07)', () => {
  it("tenant B's key on tenant A's metric code returns 404, for reads and new versions", async () => {
    await post('/v1/metrics', a.adminKey, { ...llmTokens, code: 'only_in_a' });
    const read = await api.request('GET', '/v1/metrics/only_in_a', { token: b.adminKey });
    expect(read.statusCode).toBe(404);
    const version = await post('/v1/metrics/only_in_a/versions', b.adminKey, {
      aggregation: 'count',
    });
    expect(version.statusCode).toBe(404);
    const list = await api.request('GET', '/v1/metrics?limit=200', { token: b.adminKey });
    expect(list.json<{ data: MetricBody[] }>().data.map((m) => m.code)).toEqual(['tokens']);
    // Tenant A's metric is unchanged by B's attempt.
    const own = await api.request('GET', '/v1/metrics/only_in_a', { token: a.adminKey });
    expect(own.json<MetricBody>().versions).toHaveLength(1);
  });

  it('lets two tenants use the same code independently', async () => {
    const res = await post('/v1/metrics', b.adminKey, { ...llmTokens, code: 'only_in_a' });
    expect(res.statusCode).toBe(201);
  });
});

describe('POST /v1/metrics/{code}/preview (LLD 6 §2, blueprint S6)', () => {
  const DAY = 86_400_000;

  async function events(tenant: Tenant, rows: { ageMs: number; properties: string }[]) {
    const now = Date.now();
    await insertEvents(
      api.ch.client,
      rows.map((r, i) => ({
        tenantId: tenant.tenantId,
        customerId: tenant.customerId,
        code: 'preview_tokens',
        timestampMs: now - r.ageMs,
        transactionId: `evt_${randomUUID()}`,
        properties: r.properties,
        receivedAtMs: now - r.ageMs + i,
        sourcePartition: 0,
        sourceOffset: 0n,
      })),
      `preview-test:${randomUUID()}`,
    );
  }

  it("runs a draft over the tenant's last 7 days without saving anything", async () => {
    await events(a, [
      { ageMs: 60_000, properties: '{"tokens":1200.000000000001,"model":"large"}' },
      { ageMs: 120_000, properties: '{"tokens":90,"model":"small"}' },
      { ageMs: 180_000, properties: '{"tokens":"12","model":"large"}' },
      { ageMs: 8 * DAY, properties: '{"tokens":5000,"model":"large"}' },
    ]);
    await events(b, [{ ageMs: 60_000, properties: '{"tokens":7777,"model":"large"}' }]);

    const res = await post('/v1/metrics/preview_tokens/preview', a.adminKey, {
      aggregation: 'sum',
      property: 'tokens',
      filters: [{ property: 'model', op: 'eq', values: ['large'] }],
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('"properties":{"tokens":1200.000000000001,"model":"large"}');
    const body = res.json<{
      code: string;
      from: string;
      to: string;
      matched_events: number;
      quantity: string;
      ignored_events: number;
      sample: { status: string }[];
    }>();
    expect(body).toMatchObject({
      code: 'preview_tokens',
      matched_events: 2,
      quantity: '1200.000000000001',
      ignored_events: 1,
    });
    expect(Date.parse(body.to) - Date.parse(body.from)).toBe(7 * DAY);
    expect(body.sample.map((e) => e.status)).toEqual(['counted', 'filtered_out', 'ignored']);
    const saved = await api.request('GET', '/v1/metrics/preview_tokens', { token: a.adminKey });
    expect(saved.statusCode).toBe(404);
  });

  it('refuses an invalid draft with 400', async () => {
    const res = await post('/v1/metrics/preview_tokens/preview', a.adminKey, {
      aggregation: 'sum',
    });
    expect(res.statusCode).toBe(400);
  });

  it("isolation: tenant B's preview sees only tenant B's events (FR-TEN-07)", async () => {
    const res = await post('/v1/metrics/preview_tokens/preview', b.adminKey, {
      aggregation: 'sum',
      property: 'tokens',
    });
    expect(res.json()).toMatchObject({ matched_events: 1, quantity: '7777' });
  });
});

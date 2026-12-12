import { secretContext } from '@meterline/webhooks';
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

interface EndpointBody {
  id: string;
  object: string;
  url: string;
  event_types: string[];
  status: string;
  disabled_reason: string | null;
  secret?: string;
}

const HOOK = 'https://hooks.acme.example/meterline';

function call(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  body?: unknown,
  token = a.adminKey,
  headers: Record<string, string> = {},
) {
  return api.request(method, url, { token, headers, ...(body === undefined ? {} : { body }) });
}

async function create(eventTypes = ['invoice.finalized', 'invoice.paid']): Promise<EndpointBody> {
  const res = await call('POST', '/v1/webhook-endpoints', { url: HOOK, event_types: eventTypes });
  expect(res.statusCode).toBe(201);
  return res.json<EndpointBody>();
}

async function storedSecrets(endpointId: string, tenantId = a.tenantId): Promise<string[]> {
  const { rows } = await api.t.admin.query<{ secret_enc: Buffer }>(
    `SELECT secret_enc FROM webhook_endpoint_secrets
     WHERE endpoint_id = $1 AND (expires_at IS NULL OR expires_at > now()) ORDER BY id`,
    [endpointId],
  );
  return rows.map((r) => api.secretBox.open(r.secret_enc, secretContext(tenantId, endpointId)));
}

describe('POST /v1/webhook-endpoints (FR-WHK-01..03)', () => {
  it('registers an endpoint and shows its secret once, stored sealed', async () => {
    const endpoint = await create(['invoice.paid', 'invoice.paid', 'invoice.finalized']);
    expect(endpoint).toMatchObject({
      object: 'webhook_endpoint',
      url: HOOK,
      event_types: ['invoice.paid', 'invoice.finalized'],
      status: 'enabled',
      disabled_reason: null,
    });
    expect(endpoint.secret).toMatch(/^whsec_/);
    expect(await storedSecrets(endpoint.id)).toEqual([endpoint.secret]);
    const raw = await api.t.admin.query<{ secret_enc: Buffer }>(
      'SELECT secret_enc FROM webhook_endpoint_secrets WHERE endpoint_id = $1',
      [endpoint.id],
    );
    expect(raw.rows[0]?.secret_enc.includes(Buffer.from(endpoint.secret ?? ''))).toBe(false);
    const audit = await api.t.admin.query<{ action: string; after: unknown }>(
      'SELECT action, after FROM audit_log WHERE target_id = $1',
      [endpoint.id],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]?.action).toBe('webhook_endpoint.created');
    expect(JSON.stringify(audit.rows[0]?.after)).not.toContain('whsec_');

    const list = await call('GET', '/v1/webhook-endpoints');
    expect(list.json<{ data: EndpointBody[] }>().data.find((e) => e.id === endpoint.id)).toEqual({
      ...endpoint,
      secret: undefined,
      created_at: expect.any(String) as unknown,
    });
    expect(list.body).not.toContain('whsec_');
  });

  it('replays an Idempotency-Key with the same secret, never kept in clear', async () => {
    const headers = { 'idempotency-key': 'create-hook-1' };
    const body = { url: HOOK, event_types: ['invoice.voided'] };
    const first = await call('POST', '/v1/webhook-endpoints', body, a.adminKey, headers);
    const again = await call('POST', '/v1/webhook-endpoints', body, a.adminKey, headers);
    expect(again.statusCode).toBe(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body).toBe(first.body);
    const stored = await api.t.admin.query<{ body: string }>(
      `SELECT response_body::text AS body FROM idempotency_keys WHERE key = 'create-hook-1'`,
    );
    expect(stored.rows[0]?.body).not.toContain('whsec_');
  });

  it('refuses plain http, a private address, unknown hosts and unknown event types', async () => {
    const cases: [unknown, string][] = [
      [{ url: 'http://hooks.acme.example/', event_types: ['invoice.paid'] }, '/url'],
      [{ url: 'https://billing.internal.example/', event_types: ['invoice.paid'] }, '/url'],
      [{ url: 'https://nowhere.invalid/', event_types: ['invoice.paid'] }, '/url'],
      [{ url: HOOK, event_types: ['invoice.exploded'] }, '/event_types/0'],
      [{ url: HOOK, event_types: [] }, '/event_types'],
    ];
    for (const [body, pointer] of cases) {
      const res = await call('POST', '/v1/webhook-endpoints', body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json<{ errors: { pointer: string }[] }>().errors[0]?.pointer).toBe(pointer);
    }
  });
});

describe('PATCH, DELETE, rotate-secret and test', () => {
  it('changes event types, disables and enables', async () => {
    const endpoint = await create();
    const types = await call('PATCH', `/v1/webhook-endpoints/${endpoint.id}`, {
      event_types: ['credit_note.created'],
    });
    expect(types.json<EndpointBody>().event_types).toEqual(['credit_note.created']);
    const off = await call('PATCH', `/v1/webhook-endpoints/${endpoint.id}`, { enabled: false });
    expect(off.json<EndpointBody>()).toMatchObject({
      status: 'disabled',
      disabled_reason: 'disabled by an admin',
    });
    const ping = await call('POST', `/v1/webhook-endpoints/${endpoint.id}/test`);
    expect(ping.statusCode).toBe(409);
    expect(ping.json<{ code: string }>().code).toBe('endpoint_disabled');
    const on = await call('PATCH', `/v1/webhook-endpoints/${endpoint.id}`, { enabled: true });
    expect(on.json<EndpointBody>()).toMatchObject({ status: 'enabled', disabled_reason: null });
    const bad = await call('PATCH', `/v1/webhook-endpoints/${endpoint.id}`, {
      url: 'https://x.internal.example/',
    });
    expect(bad.statusCode).toBe(400);
    expect((await call('PATCH', `/v1/webhook-endpoints/${endpoint.id}`, {})).statusCode).toBe(400);
  });

  it('rotates: a new secret, and the old one signs for 24 h more (ADR-008)', async () => {
    const endpoint = await create();
    const before = Date.now();
    const res = await call('POST', `/v1/webhook-endpoints/${endpoint.id}/rotate-secret`);
    expect(res.statusCode).toBe(200);
    const rotated = res.json<{ secret: string; previous_secret_expires_at: string }>();
    expect(rotated.secret).not.toBe(endpoint.secret);
    const expires = Date.parse(rotated.previous_secret_expires_at);
    expect(expires).toBeGreaterThanOrEqual(before + 24 * 3_600_000);
    expect(expires).toBeLessThan(Date.now() + 24 * 3_600_000 + 1000);
    expect(await storedSecrets(endpoint.id)).toEqual([endpoint.secret, rotated.secret]);
  });

  it('pings the one endpoint through the outbox', async () => {
    const endpoint = await create(['invoice.voided']);
    const res = await call('POST', `/v1/webhook-endpoints/${endpoint.id}/test`);
    expect(res.statusCode).toBe(200);
    const body = res.json<{ message_id: string; delivery_id: string }>();
    const { rows } = await api.t.admin.query<{ endpoint_id: string; type: string; key: string }>(
      `SELECT d.endpoint_id, m.type, j.key FROM webhook_deliveries d
       JOIN webhook_messages m ON m.id = d.message_id
       JOIN graphile_worker._private_jobs j ON j.key = $2 || ':wh:' || d.id
       WHERE d.id = $1`,
      [body.delivery_id, a.tenantId],
    );
    expect(rows).toEqual([
      { endpoint_id: endpoint.id, type: 'ping', key: `${a.tenantId}:wh:${body.delivery_id}` },
    ]);
  });

  it('deletes: gone from reads, its log kept', async () => {
    const endpoint = await create();
    await call('POST', `/v1/webhook-endpoints/${endpoint.id}/test`);
    const res = await call('DELETE', `/v1/webhook-endpoints/${endpoint.id}`);
    expect(res.json()).toEqual({ id: endpoint.id, object: 'webhook_endpoint', deleted: true });
    const list = await call('GET', '/v1/webhook-endpoints');
    expect(list.json<{ data: EndpointBody[] }>().data.map((e) => e.id)).not.toContain(endpoint.id);
    expect((await call('DELETE', `/v1/webhook-endpoints/${endpoint.id}`)).statusCode).toBe(404);
    const log = await api.t.admin.query('SELECT 1 FROM webhook_deliveries WHERE endpoint_id = $1', [
      endpoint.id,
    ]);
    expect(log.rows).toHaveLength(1);
  });
});

describe('isolation (FR-TEN-07)', () => {
  it("tenant B's key on tenant A's endpoint id is 404 everywhere", async () => {
    const endpoint = await create();
    const path = `/v1/webhook-endpoints/${endpoint.id}`;
    const answers = [
      await call('PATCH', path, { enabled: false }, b.adminKey),
      await call('DELETE', path, undefined, b.adminKey),
      await call('POST', `${path}/rotate-secret`, undefined, b.adminKey),
      await call('POST', `${path}/test`, undefined, b.adminKey),
    ];
    expect(answers.map((r) => r.statusCode)).toEqual([404, 404, 404, 404]);
    const list = await call('GET', '/v1/webhook-endpoints', undefined, b.adminKey);
    expect(list.json<{ data: EndpointBody[] }>().data.map((e) => e.id)).not.toContain(endpoint.id);
    expect(
      (await call('PATCH', '/v1/webhook-endpoints/not-a-uuid', { enabled: true })).statusCode,
    ).toBe(404);
  });
});

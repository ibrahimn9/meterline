import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startApi } from './support.ts';
import type { ApiHarness, SignedIn, Tenant } from './support.ts';

let api: ApiHarness;
let me: SignedIn;
let other: SignedIn;
let keyed: Tenant;
let rival: Tenant;

interface Entry {
  id: string;
  actor: { type: string; id: string };
  action: string;
  target: { type: string; id: string };
  before: unknown;
  after: unknown;
  request_id: string | null;
}
interface Page {
  data: Entry[];
  next_cursor: string | null;
}

beforeAll(async () => {
  api = await startApi();
  me = await api.signup('Audited Co');
  other = await api.signup('Other Co');
  keyed = await api.tenant('AUDK');
  rival = await api.tenant('AUDR');
});
afterAll(async () => {
  await api.close();
});

async function createKey(user: SignedIn, name: string): Promise<string> {
  const res = await api.request('POST', '/v1/api-keys', {
    body: { name, scope: 'ingest' },
    headers: user.headers(true),
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json<{ id: string }>().id;
}

const read = async (url: string, options: { token?: string; headers?: Record<string, string> }) => {
  const res = await api.request('GET', url, options);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<Page>();
};

describe('GET /v1/audit-log (FR-AUD-01/02)', () => {
  it('lists the changes of a dashboard user, newest first, with actor and request id', async () => {
    const first = await createKey(me, 'First');
    const second = await createKey(me, 'Second');
    const page = await read('/v1/audit-log', { headers: me.headers() });
    const ours = page.data.filter((e) => e.action === 'api_key.created');
    expect(ours.map((e) => e.target.id)).toEqual([second, first]);
    expect(ours[0]).toMatchObject({
      actor: { type: 'user', id: me.userId },
      target: { type: 'api_key', id: second },
      before: null,
      after: { name: 'Second', scope: 'ingest' },
    });
    expect(ours[0]?.request_id).toEqual(expect.any(String));
    expect(Number(ours[0]?.id)).toBeGreaterThan(Number(ours[1]?.id));
  });

  it('records an admin key as the actor of an API change', async () => {
    const created = await api.request('POST', '/v1/customers', {
      token: keyed.adminKey,
      body: { external_id: 'audited-1', name: 'Audited One' },
    });
    expect(created.statusCode, created.body).toBe(201);
    const customer = created.json<{ id: string }>().id;
    const archived = await api.request('POST', '/v1/customers/ext:audited-1/archive', {
      token: keyed.adminKey,
    });
    expect(archived.statusCode, archived.body).toBe(200);

    const page = await read(`/v1/audit-log?target_type=customer&target_id=${customer}`, {
      token: keyed.adminKey,
    });
    expect(page.data).toHaveLength(1);
    expect(page.data[0]).toMatchObject({
      actor: { type: 'api_key' },
      action: 'customer.archived',
      target: { type: 'customer', id: customer },
      before: { status: 'active', pii_erased: false },
      after: { status: 'archived', pii_erased: false },
    });
  });

  it('filters by target type alone', async () => {
    await createKey(me, 'Filtered');
    const page = await read('/v1/audit-log?target_type=api_key', { headers: me.headers() });
    expect(page.data.length).toBeGreaterThan(0);
    expect(page.data.every((e) => e.target.type === 'api_key')).toBe(true);
    const none = await read('/v1/audit-log?target_type=invoice', { headers: me.headers() });
    expect(none).toEqual({ data: [], next_cursor: null });
  });

  it('pages with a cursor, without gaps or repeats', async () => {
    for (const name of ['P1', 'P2', 'P3']) await createKey(me, name);
    const all = await read('/v1/audit-log?limit=200', { headers: me.headers() });
    const seen: string[] = [];
    let url: string | null = '/v1/audit-log?limit=2';
    while (url !== null) {
      const page = await read(url, { headers: me.headers() });
      expect(page.data.length).toBeLessThanOrEqual(2);
      seen.push(...page.data.map((e) => e.id));
      url = page.next_cursor === null ? null : `/v1/audit-log?limit=2&cursor=${page.next_cursor}`;
    }
    expect(seen).toEqual(all.data.map((e) => e.id));
    expect(seen.length).toBeGreaterThanOrEqual(5);
  });

  it("never shows another tenant's entries, even by target id", async () => {
    const mine = await createKey(me, 'Private');
    const theirs = await read(`/v1/audit-log?target_type=api_key&target_id=${mine}`, {
      headers: other.headers(),
    });
    expect(theirs).toEqual({ data: [], next_cursor: null });
    const everything = await read('/v1/audit-log?limit=200', { headers: other.headers() });
    expect(everything.data.some((e) => e.target.id === mine)).toBe(false);

    const byKey = await read('/v1/audit-log?limit=200', { token: rival.adminKey });
    expect(byKey.data.some((e) => e.actor.id === me.userId)).toBe(false);
  });

  it('rejects a forged cursor and out-of-range filters with 400', async () => {
    const forged = Buffer.from(JSON.stringify({ after: '99999999999999999999' })).toString(
      'base64url',
    );
    for (const url of [
      `/v1/audit-log?cursor=${forged}`,
      '/v1/audit-log?cursor=not-a-cursor',
      `/v1/audit-log?target_type=${'x'.repeat(65)}`,
      '/v1/audit-log?target_id=',
      '/v1/audit-log?limit=0',
    ]) {
      const res = await api.request('GET', url, { headers: me.headers() });
      expect(res.statusCode, url).toBe(400);
    }
  });

  it('needs a session or an admin key', async () => {
    expect((await api.request('GET', '/v1/audit-log')).statusCode).toBe(401);
    const ingest = 'ml_ingest_AuditLogTestIngestKey000000000000000000000';
    await api.addKey(keyed.tenantId, 'ingest', ingest);
    expect((await api.request('GET', '/v1/audit-log', { token: ingest })).statusCode).toBe(403);
  });
});

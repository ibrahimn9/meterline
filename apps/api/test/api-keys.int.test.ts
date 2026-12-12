import { createHash, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startApi } from './support.ts';
import type { ApiHarness, SignedIn } from './support.ts';

let api: ApiHarness;
let me: SignedIn;
let other: SignedIn;

beforeAll(async () => {
  api = await startApi();
  me = await api.signup('Key Owner');
  other = await api.signup('Someone Else');
});
afterAll(async () => {
  await api.close();
});

interface KeyBody {
  id: string;
  name: string;
  scope: string;
  display_prefix: string;
  status: string;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
  key?: string;
}

async function create(
  name: string,
  scope: 'ingest' | 'admin',
  headers: Record<string, string> = {},
) {
  const res = await api.request('POST', '/v1/api-keys', {
    body: { name, scope },
    headers: { ...me.headers(true), ...headers },
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json<KeyBody & { key: string }>();
}

const useKey = (key: string) => api.request('GET', '/v1/customers', { token: key });

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 10_000;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    value = await read();
  }
  return value;
}

describe('POST /v1/api-keys (FR-TEN-03/04, NFR-SEC-02)', () => {
  it('shows the full key once and stores only its SHA-256', async () => {
    const created = await create('Backoffice', 'admin');
    expect(created.key).toMatch(/^ml_admin_[A-Za-z0-9]{43}$/);
    expect(created).toMatchObject({
      name: 'Backoffice',
      scope: 'admin',
      status: 'active',
      display_prefix: created.key.slice(0, 13),
    });
    const { rows } = await api.t.admin.query<{ key_hash: Buffer; created_by: string }>(
      'SELECT key_hash, created_by FROM api_keys WHERE id = $1',
      [created.id],
    );
    expect(rows[0]?.key_hash).toEqual(createHash('sha256').update(created.key).digest());
    expect(rows[0]?.created_by).toBe(me.userId);
    const listed = await api.request('GET', '/v1/api-keys', { headers: me.headers() });
    expect(listed.body).not.toContain(created.key);
    expect(listed.json<{ data: KeyBody[] }>().data[0]?.id).toBe(created.id);
  });

  it('replays the same key for the same Idempotency-Key, sealed at rest', async () => {
    const key = randomUUID();
    const first = await create('Replay', 'ingest', { 'idempotency-key': key });
    const again = await api.request('POST', '/v1/api-keys', {
      body: { name: 'Replay', scope: 'ingest' },
      headers: { ...me.headers(true), 'idempotency-key': key },
    });
    expect(again.json<{ key: string }>().key).toBe(first.key);
    const { rows } = await api.t.admin.query<{ body: string }>(
      'SELECT response_body::text AS body FROM idempotency_keys WHERE key = $1',
      [key],
    );
    expect(rows[0]?.body).not.toContain(first.key);
  });

  it('issues a key that works at once and records when it was last used', async () => {
    const created = await create('Works', 'admin');
    expect((await useKey(created.key)).statusCode).toBe(200);
    const used = await until(
      async () => {
        const res = await api.request('GET', '/v1/api-keys', { headers: me.headers() });
        return res.json<{ data: KeyBody[] }>().data.find((k) => k.id === created.id);
      },
      (key) => key?.last_used_at != null,
    );
    expect(used?.last_used_at).not.toBeNull();
  });

  it('is for dashboard sessions only: an admin key cannot list or mint keys', async () => {
    const created = await create('Leaky', 'admin');
    for (const [method, url] of [
      ['GET', '/v1/api-keys'],
      ['POST', '/v1/api-keys'],
    ] as const) {
      const res = await api.request(method, url, {
        token: created.key,
        ...(method === 'POST' ? { body: { name: 'x', scope: 'admin' } } : {}),
      });
      expect(res.statusCode).toBe(403);
      expect(res.json<{ code: string }>().code).toBe('session_required');
    }
  });
});

describe('revoke and rotate (FR-TEN-03/05)', () => {
  it('a revoked key is refused at once; revoking again is a no-op', async () => {
    const created = await create('Doomed', 'admin');
    expect((await useKey(created.key)).statusCode).toBe(200);
    const res = await api.request('POST', `/v1/api-keys/${created.id}/revoke`, {
      headers: me.headers(true),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<KeyBody>()).toMatchObject({ status: 'revoked' });
    const refused = await until(
      () => useKey(created.key).then((r) => r.statusCode),
      (code) => code === 401,
    );
    expect(refused).toBe(401);
    const again = await api.request('POST', `/v1/api-keys/${created.id}/revoke`, {
      headers: me.headers(true),
    });
    expect(again.json<KeyBody>().revoked_at).toBe(res.json<KeyBody>().revoked_at);
  });

  it('rotation issues a new key and keeps the old one working until the overlap ends', async () => {
    const old = await create('Rotating', 'admin');
    const res = await api.request('POST', `/v1/api-keys/${old.id}/rotate`, {
      body: { overlap_hours: 24 },
      headers: me.headers(true),
    });
    expect(res.statusCode).toBe(201);
    const body = res.json<{ key: KeyBody & { key: string }; previous: KeyBody }>();
    expect(body.key).toMatchObject({ name: 'Rotating', scope: 'admin', status: 'active' });
    expect(body.previous).toMatchObject({ id: old.id, status: 'expiring' });
    const hours = (Date.parse(body.previous.expires_at ?? '') - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThanOrEqual(24);
    expect((await useKey(body.key.key)).statusCode).toBe(200);
    expect((await useKey(old.key)).statusCode).toBe(200);

    // Once the overlap has passed, the old key is refused.
    await api.t.admin.query(
      `UPDATE api_keys SET expires_at = now() - interval '1 s' WHERE id = $1`,
      [old.id],
    );
    await api.request('POST', `/v1/api-keys/${body.key.id}/revoke`, { headers: me.headers(true) });
    const refused = await until(
      () => useKey(old.key).then((r) => r.statusCode),
      (code) => code === 401,
    );
    expect(refused).toBe(401);
  });

  it('refuses to rotate a revoked key, and an overlap over 7 days', async () => {
    const created = await create('Gone', 'ingest');
    await api.request('POST', `/v1/api-keys/${created.id}/revoke`, { headers: me.headers(true) });
    const revoked = await api.request('POST', `/v1/api-keys/${created.id}/rotate`, {
      body: { overlap_hours: 1 },
      headers: me.headers(true),
    });
    expect(revoked.json<{ code: string }>().code).toBe('api_key_revoked');
    const live = await create('Live', 'ingest');
    const tooLong = await api.request('POST', `/v1/api-keys/${live.id}/rotate`, {
      body: { overlap_hours: 169 },
      headers: me.headers(true),
    });
    expect(tooLong.statusCode).toBe(400);
  });

  it("answers 404 to another tenant's key id", async () => {
    const created = await create('Mine', 'admin');
    for (const [url, body] of [
      [`/v1/api-keys/${created.id}/revoke`, undefined],
      [`/v1/api-keys/${created.id}/rotate`, { overlap_hours: 1 }],
    ] as const) {
      const res = await api.request('POST', url, {
        ...(body === undefined ? {} : { body }),
        headers: other.headers(true),
      });
      expect(res.statusCode, url).toBe(404);
    }
    expect((await useKey(created.key)).statusCode).toBe(200);
  });
});

import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { createKeyAuthenticator } from '../src/index.ts';
import type { ApiKeyCache, ApiKeyScope, CachedApiKey, ResolvedApiKey } from '../src/index.ts';

const TENANT = '0193b2a0-0000-7000-8000-000000000001';
const KEY_ID = '0193b2a0-0000-7000-8000-000000000003';
const NOW = Date.parse('2026-12-11T12:00:00Z');
const TOKEN = 'ml_ingest_example';
const HASH = createHash('sha256').update(TOKEN).digest('hex');

function fakeApiKeyCache(failing = false): ApiKeyCache & { entries: Map<string, CachedApiKey> } {
  const entries = new Map<string, CachedApiKey>();
  const guard = () => (failing ? Promise.reject(new Error('redis down')) : Promise.resolve());
  return {
    entries,
    get: async (hash) => (await guard(), entries.get(hash) ?? null),
    set: async (hash, entry) => (await guard(), void entries.set(hash, entry)),
    revoke: async (hash) => (await guard(), void entries.delete(hash)),
  };
}

function apiKeyRecord(overrides: Partial<ResolvedApiKey> = {}): ResolvedApiKey {
  return {
    keyId: KEY_ID,
    tenantId: TENANT,
    scope: 'ingest',
    expiresAt: null,
    revokedAt: null,
    ...overrides,
  };
}

function setup(
  record: ResolvedApiKey | null,
  cache = fakeApiKeyCache(),
  scope: ApiKeyScope = 'ingest',
) {
  const lookups: string[] = [];
  const cacheErrors: unknown[] = [];
  const auth = createKeyAuthenticator({
    scope,
    cache,
    resolve: (hash) => (lookups.push(Buffer.from(hash).toString('hex')), Promise.resolve(record)),
    clock: { nowMs: () => NOW },
    onCacheError: (e) => cacheErrors.push(e),
  });
  return { auth, cache, lookups, cacheErrors };
}

describe('createKeyAuthenticator (LLD 3 §2.1, LLD 6 §1)', () => {
  it('accepts an ingest key, looks it up by SHA-256 and caches it', async () => {
    const { auth, cache, lookups } = setup(apiKeyRecord());
    expect(await auth.authenticate(`Bearer ${TOKEN}`)).toEqual({
      ok: true,
      key: { tenantId: TENANT, keyId: KEY_ID },
    });
    expect(lookups).toEqual([HASH]);
    expect(cache.entries.get(HASH)).toEqual({
      tenantId: TENANT,
      keyId: KEY_ID,
      scope: 'ingest',
      expiresAt: null,
    });
    // Second request: served from the cache.
    await auth.authenticate(`Bearer ${TOKEN}`);
    expect(lookups).toHaveLength(1);
  });

  it.each([
    ['no header', undefined],
    ['another scheme', `Basic ${TOKEN}`],
    ['an empty token', 'Bearer '],
    ['an oversized token', `Bearer ${'x'.repeat(257)}`],
  ])('refuses %s with 401 before any lookup', async (_case, header) => {
    const { auth, lookups } = setup(apiKeyRecord());
    expect(await auth.authenticate(header)).toEqual({ ok: false, code: 'unauthorized' });
    expect(lookups).toEqual([]);
  });

  it('refuses unknown and revoked keys with 401 and caches neither', async () => {
    for (const record of [null, apiKeyRecord({ revokedAt: new Date(NOW - 1) })]) {
      const { auth, cache } = setup(record);
      expect(await auth.authenticate(`Bearer ${TOKEN}`)).toEqual({
        ok: false,
        code: 'unauthorized',
      });
      expect(cache.entries.size).toBe(0);
    }
  });

  it('refuses an expired key, also when the cache still holds it', async () => {
    const { auth, cache } = setup(apiKeyRecord({ expiresAt: new Date(NOW) }));
    expect(await auth.authenticate(`Bearer ${TOKEN}`)).toEqual({ ok: false, code: 'unauthorized' });
    cache.entries.set(HASH, {
      tenantId: TENANT,
      keyId: KEY_ID,
      scope: 'ingest',
      expiresAt: NOW - 1,
    });
    expect(await auth.authenticate(`Bearer ${TOKEN}`)).toEqual({ ok: false, code: 'unauthorized' });
  });

  it('accepts a key that expires later (rotation overlap, FR-TEN-05)', async () => {
    const { auth } = setup(apiKeyRecord({ expiresAt: new Date(NOW + 1000) }));
    expect((await auth.authenticate(`Bearer ${TOKEN}`)).ok).toBe(true);
  });

  it('refuses an admin key with 403 (LLD 3 §2: scope must be ingest)', async () => {
    const { auth } = setup(apiKeyRecord({ scope: 'admin' }));
    expect(await auth.authenticate(`Bearer ${TOKEN}`)).toEqual({
      ok: false,
      code: 'insufficient_scope',
    });
  });

  it('lets only its own scope through: the API takes admin keys and refuses ingest keys', async () => {
    const admin = setup(apiKeyRecord({ scope: 'admin' }), fakeApiKeyCache(), 'admin');
    expect((await admin.auth.authenticate(`Bearer ${TOKEN}`)).ok).toBe(true);
    const ingest = setup(apiKeyRecord(), fakeApiKeyCache(), 'admin');
    expect(await ingest.auth.authenticate(`Bearer ${TOKEN}`)).toEqual({
      ok: false,
      code: 'insufficient_scope',
    });
  });

  it('falls back to PostgreSQL when Redis fails', async () => {
    const { auth, lookups, cacheErrors } = setup(apiKeyRecord(), fakeApiKeyCache(true));
    expect((await auth.authenticate(`Bearer ${TOKEN}`)).ok).toBe(true);
    expect(lookups).toHaveLength(1);
    expect(cacheErrors).toHaveLength(2);
  });
});

describe('onUsed (last_used_at, LLD 1 §3.1)', () => {
  it('is told about accepted keys only', async () => {
    const used: unknown[] = [];
    const make = (record: ResolvedApiKey | null) =>
      createKeyAuthenticator({
        scope: 'ingest',
        cache: fakeApiKeyCache(),
        resolve: () => Promise.resolve(record),
        clock: { nowMs: () => NOW },
        onCacheError: () => undefined,
        onUsed: (key) => used.push(key),
      });
    await make(apiKeyRecord()).authenticate(`Bearer ${TOKEN}`);
    await make(apiKeyRecord({ revokedAt: new Date(NOW) })).authenticate(`Bearer ${TOKEN}`);
    await make(apiKeyRecord({ scope: 'admin' })).authenticate(`Bearer ${TOKEN}`);
    await make(null).authenticate(`Bearer ${TOKEN}`);
    expect(used).toEqual([{ tenantId: TENANT, keyId: KEY_ID }]);
  });
});

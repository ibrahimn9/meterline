import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { createAuthenticator } from '../src/auth.ts';
import { apiKeyRecord, clockAt, fakeApiKeyCache, KEY_ID, TENANT } from './fakes.ts';
import type { ApiKeyRecord } from '@meterline/db';

const NOW = Date.parse('2026-12-11T12:00:00Z');
const TOKEN = 'ml_ingest_9fK2abc';
const HASH = createHash('sha256').update(TOKEN).digest('hex');

function setup(record: ApiKeyRecord | null, cache = fakeApiKeyCache()) {
  const lookups: string[] = [];
  const cacheErrors: unknown[] = [];
  const auth = createAuthenticator({
    cache,
    resolve: (hash) => (lookups.push(Buffer.from(hash).toString('hex')), Promise.resolve(record)),
    clock: clockAt(NOW),
    onCacheError: (e) => cacheErrors.push(e),
  });
  return { auth, cache, lookups, cacheErrors };
}

describe('createAuthenticator (LLD 3 §2.1)', () => {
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

  it('falls back to PostgreSQL when Redis fails', async () => {
    const { auth, lookups, cacheErrors } = setup(apiKeyRecord(), fakeApiKeyCache(true));
    expect((await auth.authenticate(`Bearer ${TOKEN}`)).ok).toBe(true);
    expect(lookups).toHaveLength(1);
    expect(cacheErrors).toHaveLength(2);
  });
});

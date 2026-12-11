/**
 * Bearer-key authentication for the ingest endpoints (LLD 3 §2 steps 1–2, §2.1; FR-TEN-03/04).
 * Redis caches usable keys for 60 s; on a miss, or when Redis fails, PostgreSQL answers through
 * resolve_api_key (ADR-015). Only the SHA-256 of a key is ever stored or looked up (NFR-SEC-02).
 */
import { createHash } from 'node:crypto';

import type { ApiKeyRecord } from '@meterline/db';
import type { Clock } from '@meterline/domain';
import type { ApiKeyCache, CachedApiKey } from '@meterline/redis';

export interface AuthenticatedKey {
  tenantId: string;
  keyId: string;
}

export type AuthOutcome =
  { ok: true; key: AuthenticatedKey } | { ok: false; code: 'unauthorized' | 'insufficient_scope' };

export interface AuthenticatorDeps {
  cache: ApiKeyCache;
  resolve: (keyHash: Uint8Array) => Promise<ApiKeyRecord | null>;
  clock: Clock;
  /** Redis errors are not fatal: PostgreSQL still answers. */
  onCacheError: (error: unknown) => void;
}

/** Longer than any key we issue (`ml_ingest_` + 43 base62 characters); refuse before hashing. */
const MAX_TOKEN_LENGTH = 256;

export function createAuthenticator(deps: AuthenticatorDeps) {
  async function cached(hashHex: string): Promise<CachedApiKey | null> {
    try {
      return await deps.cache.get(hashHex);
    } catch (error) {
      deps.onCacheError(error);
      return null;
    }
  }

  async function lookUp(hash: Buffer): Promise<CachedApiKey | null> {
    const hashHex = hash.toString('hex');
    const hit = await cached(hashHex);
    if (hit) return hit;
    const record = await deps.resolve(hash);
    if (!record || record.revokedAt !== null) return null;
    const entry: CachedApiKey = {
      tenantId: record.tenantId,
      keyId: record.keyId,
      scope: record.scope,
      expiresAt: record.expiresAt?.getTime() ?? null,
    };
    try {
      await deps.cache.set(hashHex, entry);
    } catch (error) {
      deps.onCacheError(error);
    }
    return entry;
  }

  return {
    async authenticate(authorization: string | undefined): Promise<AuthOutcome> {
      const match = /^Bearer (\S+)$/.exec(authorization ?? '');
      const token = match?.[1];
      if (token === undefined || token.length > MAX_TOKEN_LENGTH) {
        return { ok: false, code: 'unauthorized' };
      }
      const key = await lookUp(createHash('sha256').update(token, 'utf8').digest());
      // An expired key may still sit in the cache until its TTL runs out, so check every time.
      if (!key || (key.expiresAt !== null && key.expiresAt <= deps.clock.nowMs())) {
        return { ok: false, code: 'unauthorized' };
      }
      // LLD 3 §2: "reject if revoked/expired/scope≠ingest".
      if (key.scope !== 'ingest') return { ok: false, code: 'insufficient_scope' };
      return { ok: true, key: { tenantId: key.tenantId, keyId: key.keyId } };
    },
  };
}

export type Authenticator = ReturnType<typeof createAuthenticator>;

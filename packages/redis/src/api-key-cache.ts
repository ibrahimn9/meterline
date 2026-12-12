/** API key cache (LLD 3 §2.1): `ak:{sha256hex}` → `{tenantId, keyId, scope, expiresAt}` for 60 s. */
import { z } from 'zod';

import type { Redis } from './client.ts';

export const API_KEY_TTL_SECONDS = 60;
/** Published on revocation so instances drop any in-process copy (LLD 3 §2.1). */
export const API_KEY_REVOKED_CHANNEL = 'ak:revoked';

const cachedApiKeySchema = z.strictObject({
  tenantId: z.uuid(),
  keyId: z.uuid(),
  scope: z.enum(['ingest', 'admin']),
  /** Epoch milliseconds; null when the key does not expire. */
  expiresAt: z.int().nullable(),
});

export type CachedApiKey = z.infer<typeof cachedApiKeySchema>;
export type ApiKeyScope = CachedApiKey['scope'];

export function apiKeyCacheKey(keyHashHex: string): string {
  return `ak:${keyHashHex}`;
}

export interface ApiKeyCache {
  /** null on a miss, and for an entry that does not parse (treated as a miss). */
  get(keyHashHex: string): Promise<CachedApiKey | null>;
  /** Only usable keys are cached: the caller never stores a revoked or expired key. */
  set(keyHashHex: string, entry: CachedApiKey): Promise<void>;
  /**
   * Deletes the entry and announces it. Call after the revocation has committed. An ingest
   * instance that read the key from PostgreSQL just before that commit can still store it
   * afterwards; TODO(M6): the session-only revoke endpoint (LLD 6 §2) deletes again a few
   * seconds later to close that window (FR-TEN-03: effective in under 10 s).
   */
  revoke(keyHashHex: string): Promise<void>;
}

export function createApiKeyCache(redis: Redis): ApiKeyCache {
  return {
    async get(keyHashHex) {
      const raw = await redis.get(apiKeyCacheKey(keyHashHex));
      if (raw === null) return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return null;
      }
      const entry = cachedApiKeySchema.safeParse(parsed);
      return entry.success ? entry.data : null;
    },
    async set(keyHashHex, entry) {
      await redis.set(apiKeyCacheKey(keyHashHex), JSON.stringify(entry), {
        expiration: { type: 'EX', value: API_KEY_TTL_SECONDS },
      });
    },
    async revoke(keyHashHex) {
      await redis.del(apiKeyCacheKey(keyHashHex));
      await redis.publish(API_KEY_REVOKED_CHANNEL, keyHashHex);
    },
  };
}

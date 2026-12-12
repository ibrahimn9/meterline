/**
 * `api_keys.last_used_at` (LLD 1 §3.1), written at most once a minute per key: the first use in
 * a minute claims `aku:{keyId}` with SET NX, and only that use writes to PostgreSQL. It runs
 * after the request was authenticated and never delays or fails it.
 */
import type { Redis } from './client.ts';
import type { AuthenticatedKey } from './key-auth.ts';

export const KEY_USAGE_INTERVAL_SECONDS = 60;

export function createKeyUsageRecorder(deps: {
  redis: Redis;
  write: (key: AuthenticatedKey) => Promise<void>;
  onError: (error: unknown) => void;
}): (key: AuthenticatedKey) => void {
  return (key) => {
    const record = async () => {
      const claimed = await deps.redis.set(`aku:${key.keyId}`, '1', {
        expiration: { type: 'EX', value: KEY_USAGE_INTERVAL_SECONDS },
        condition: 'NX',
      });
      if (claimed === 'OK') await deps.write(key);
    };
    record().catch(deps.onError);
  };
}

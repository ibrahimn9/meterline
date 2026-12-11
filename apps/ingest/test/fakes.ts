import type { ApiKeyRecord, CustomerAcceptance } from '@meterline/db';
import type { LogMessage, LogProducer } from '@meterline/log';
import type {
  ApiKeyCache,
  CachedApiKey,
  CachedCustomer,
  CustomerCache,
  RateLimit,
  RateLimiter,
  TakeResult,
} from '@meterline/redis';

export const TENANT = '0193b2a0-0000-7000-8000-000000000001';
export const OTHER_TENANT = '0193b2a0-0000-7000-8000-0000000000ff';
export const CUSTOMER = '0193b2a0-0000-7000-8000-000000000002';
export const KEY_ID = '0193b2a0-0000-7000-8000-000000000003';

export function clockAt(ms: number) {
  return {
    now: ms,
    nowMs() {
      return this.now;
    },
  };
}

export function fakeApiKeyCache(
  failing = false,
): ApiKeyCache & { entries: Map<string, CachedApiKey> } {
  const entries = new Map<string, CachedApiKey>();
  const guard = () => (failing ? Promise.reject(new Error('redis down')) : Promise.resolve());
  return {
    entries,
    get: async (hash) => (await guard(), entries.get(hash) ?? null),
    set: async (hash, entry) => (await guard(), void entries.set(hash, entry)),
    revoke: async (hash) => (await guard(), void entries.delete(hash)),
  };
}

export function apiKeyRecord(overrides: Partial<ApiKeyRecord> = {}): ApiKeyRecord {
  return {
    keyId: KEY_ID,
    tenantId: TENANT,
    scope: 'ingest',
    expiresAt: null,
    revokedAt: null,
    ...overrides,
  };
}

export function fakeCustomerCache(): CustomerCache & { entries: Map<string, CachedCustomer> } {
  const entries = new Map<string, CachedCustomer>();
  return {
    entries,
    get: (t, e) => Promise.resolve(entries.get(`${t}:${e}`) ?? null),
    set: (t, e, entry) => Promise.resolve(void entries.set(`${t}:${e}`, entry)),
    invalidate: (t, e) => Promise.resolve(void entries.delete(`${t}:${e}`)),
  };
}

export function acceptance(overrides: Partial<CustomerAcceptance> = {}): CustomerAcceptance {
  return {
    customerId: CUSTOMER,
    status: 'active',
    graceHours: 24,
    subscription: null,
    ...overrides,
  };
}

export function fakeLimiter(result: TakeResult = { allowed: true }): RateLimiter & {
  calls: { tenantId: string; cost: number; limit: RateLimit }[];
} {
  const calls: { tenantId: string; cost: number; limit: RateLimit }[] = [];
  return {
    calls,
    take: (tenantId, cost, limit) => (
      calls.push({ tenantId, cost, limit }),
      Promise.resolve(result)
    ),
  };
}

export function fakeProducer(fail: (topic: string) => boolean = () => false): LogProducer & {
  sent: { topic: string; messages: LogMessage[] }[];
} {
  const sent: { topic: string; messages: LogMessage[] }[] = [];
  return {
    sent,
    send: (topic, messages) => {
      if (fail(topic)) return Promise.reject(new Error(`${topic} unavailable`));
      sent.push({ topic, messages });
      return Promise.resolve();
    },
    ping: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
  };
}

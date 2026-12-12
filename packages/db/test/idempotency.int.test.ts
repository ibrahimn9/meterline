import { createHash } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { claimIdempotencyKey, storeIdempotentResponse } from '../src/index.ts';
import { seedTenant } from './seed.ts';
import type { SeededTenant } from './seed.ts';
import { createTestDatabase } from './support.ts';
import type { TestDatabase } from './support.ts';

let t: TestDatabase;
let a: SeededTenant;
let b: SeededTenant;

beforeAll(async () => {
  t = await createTestDatabase();
  a = await seedTenant(t.admin, 'ACME');
  b = await seedTenant(t.admin, 'GLOBEX');
});
afterAll(async () => {
  await t.drop();
});

const hash = (text: string) => createHash('sha256').update(text).digest();
// Compact and with keys out of jsonb's order: a replay must give back these exact bytes.
const RESPONSE = { status: 201, body: '{"version":1,"code":"pro","price":"0.000002000"}' };

/** One request: claim, and on a new claim "create" something and store the response. */
function request(tenantId: string, key: string, body: string, fail = false) {
  return t.db.withTenantTx(tenantId, async (tx) => {
    const claim = await claimIdempotencyKey(tx, tenantId, key, hash(body));
    if (claim.kind === 'new') {
      if (fail) throw new Error('handler failed');
      await storeIdempotentResponse(tx, tenantId, key, RESPONSE);
    }
    return claim;
  });
}

describe('idempotency keys (LLD 1 §3.9, LLD 6 §1)', () => {
  it('claims a new key, then replays the stored response for the same request', async () => {
    expect(await request(a.tenantId, 'k-1', '{"a":1}')).toEqual({ kind: 'new' });
    expect(await request(a.tenantId, 'k-1', '{"a":1}')).toEqual({
      kind: 'replay',
      response: RESPONSE,
    });
  });

  it('reports a reused key when the request differs', async () => {
    await request(a.tenantId, 'k-2', '{"a":1}');
    expect(await request(a.tenantId, 'k-2', '{"a":2}')).toEqual({ kind: 'reused' });
  });

  it('frees the key when the request rolls back', async () => {
    await expect(request(a.tenantId, 'k-3', '{"a":1}', true)).rejects.toThrow('handler failed');
    expect(await request(a.tenantId, 'k-3', '{"a":1}')).toEqual({ kind: 'new' });
  });

  it('keeps keys per tenant (RLS)', async () => {
    await request(a.tenantId, 'k-4', '{"a":1}');
    expect(await request(b.tenantId, 'k-4', '{"a":1}')).toEqual({ kind: 'new' });
  });

  it('forgets a key after 24 hours', async () => {
    await request(a.tenantId, 'k-5', '{"a":1}');
    await t.admin.query(
      `UPDATE idempotency_keys SET created_at = now() - interval '24 hours 1 second'
       WHERE tenant_id = $1 AND key = 'k-5'`,
      [a.tenantId],
    );
    expect(await request(a.tenantId, 'k-5', '{"a":2}')).toEqual({ kind: 'new' });
  });

  it('makes a concurrent request with the same key wait, then replay', async () => {
    let releaseFirst = (): void => undefined;
    const firstHolds = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstClaimed = (): void => undefined;
    const claimed = new Promise<void>((resolve) => {
      firstClaimed = resolve;
    });

    const first = t.db.withTenantTx(a.tenantId, async (tx) => {
      const claim = await claimIdempotencyKey(tx, a.tenantId, 'k-6', hash('{"a":1}'));
      firstClaimed();
      await firstHolds;
      await storeIdempotentResponse(tx, a.tenantId, 'k-6', RESPONSE);
      return claim;
    });
    await claimed;
    let secondDone = false;
    const second = request(a.tenantId, 'k-6', '{"a":1}').finally(() => {
      secondDone = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(secondDone).toBe(false);

    releaseFirst();
    expect(await first).toEqual({ kind: 'new' });
    expect(await second).toEqual({ kind: 'replay', response: RESPONSE });
  });
});

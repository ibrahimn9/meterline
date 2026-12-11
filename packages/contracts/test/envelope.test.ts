import { describe, expect, it } from 'vitest';

import { checkEnvelope, checkEvent, rejectionSample, toEnvelope } from '../src/index.ts';

const TENANT = '0193b2a0-0000-7000-8000-000000000001';
const CUSTOMER = '0193b2a0-0000-7000-8000-000000000002';
const RECEIVED = 1765461802431;

/** The LLD 3 §2.5 example envelope. */
const example = {
  v: 1,
  tenant_id: TENANT,
  customer_id: CUSTOMER,
  code: 'llm_tokens',
  ts: 1765461802418,
  txn: 'req_01JF3Q8Z7M2K',
  props: '{"model":"large","tokens":1200}',
  received_at: RECEIVED,
};

describe('toEnvelope', () => {
  it('builds the LLD 3 §2.5 envelope from a checked event', () => {
    const checked = checkEvent(
      {
        transaction_id: 'req_01JF3Q8Z7M2K',
        customer_external_id: 'acme-prod',
        code: 'llm_tokens',
        timestamp: new Date(1765461802418).toISOString(),
        properties: { model: 'large', tokens: 1200 },
      },
      RECEIVED,
    );
    if (!checked.ok) throw new Error('example event must pass');
    const envelope = toEnvelope(
      checked.event,
      { tenantId: TENANT, customerId: CUSTOMER },
      RECEIVED,
    );
    expect(envelope).toEqual(example);
    expect(checkEnvelope(JSON.parse(JSON.stringify(envelope)))).toEqual({
      ok: true,
      envelope: example,
    });
  });
});

describe('checkEnvelope (sink re-validation)', () => {
  it.each([
    ['another version', { v: 2 }, 'v'],
    ['a bad tenant id', { tenant_id: 'acme' }, 'tenant_id'],
    ['a fractional ts', { ts: 1.5 }, 'ts'],
    ['a bad code', { code: 'Bad' }, 'code'],
    ['props that are not JSON', { props: '{' }, 'props'],
    ['props that are an array', { props: '[]' }, 'props'],
    ['props over 8 KB', { props: `{"p":"${'x'.repeat(8200)}"}` }, 'props'],
  ])('refuses %s', (_case, override, field) => {
    const result = checkEnvelope({ ...example, ...override });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.startsWith(`${field}:`)).toBe(true);
  });

  it('refuses unknown fields and non-objects', () => {
    expect(checkEnvelope({ ...example, extra: 1 }).ok).toBe(false);
    expect(checkEnvelope('text')).toEqual({
      ok: false,
      error: ': Invalid input: expected object, received string',
    });
  });
});

describe('rejectionSample', () => {
  it('keeps the first 512 bytes of the event JSON', () => {
    expect(rejectionSample({ a: 1 })).toBe('{"a":1}');
    const sample = rejectionSample({ p: 'é'.repeat(600) });
    expect(sample.startsWith('{"p":"éé')).toBe(true);
    expect(new TextEncoder().encode(sample).length).toBeLessThanOrEqual(512);
  });

  it('never throws, even for values JSON cannot represent', () => {
    expect(rejectionSample(undefined)).toBe('');
    expect(rejectionSample(10n)).toBe('');
  });
});

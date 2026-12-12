import { describe, expect, it } from 'vitest';

import { decodeBatch, sinkRejection } from '../src/decode.ts';
import { createBackoff } from '../src/backoff.ts';

const TENANT = '0193b2a0-0000-7000-8000-000000000001';

function envelope(txn: string, patch: object = {}) {
  return {
    v: 1,
    tenant_id: TENANT,
    customer_id: '0193b2a0-0000-7000-8000-000000000002',
    code: 'tokens',
    ts: Date.UTC(2026, 11, 1),
    txn,
    props: '{"tokens":1}',
    received_at: Date.UTC(2026, 11, 1, 0, 0, 1),
    ...patch,
  };
}

function record(offset: bigint, value: unknown) {
  return {
    offset,
    key: Buffer.from(`${TENANT}:x`),
    value:
      value === null
        ? null
        : Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)),
  };
}

describe('decodeBatch (LLD 3 §3.1)', () => {
  it('keeps the first copy of each (tenant, transaction_id) and counts the rest', () => {
    const other = '0193b2a0-0000-7000-8000-0000000000ff';
    const result = decodeBatch([
      record(10n, envelope('a')),
      record(11n, envelope('b')),
      record(12n, envelope('a', { props: '{"tokens":999}' })),
      record(13n, envelope('a', { tenant_id: other })),
    ]);
    expect(result.unique.map((e) => [e.offset, e.envelope.tenant_id, e.envelope.txn])).toEqual([
      [10n, TENANT, 'a'],
      [11n, TENANT, 'b'],
      [13n, other, 'a'],
    ]);
    // The first copy wins (FR-ING-04): its properties, not the later one's.
    expect(result.unique[0]?.envelope.props).toBe('{"tokens":1}');
    // The later copy, for the registry's duplicate count.
    expect(result.copies.map((e) => [e.offset, e.envelope.txn])).toEqual([[12n, 'a']]);
    expect(result.invalid).toEqual([]);
  });

  it('dead-letters what is not a storable v1 envelope', () => {
    const result = decodeBatch([
      record(1n, null),
      record(2n, '{nope'),
      record(3n, envelope('c', { v: 2 })),
      record(4n, envelope('d', { ts: Date.UTC(2300, 0, 1) })),
      record(5n, envelope('e', { received_at: Date.UTC(1899, 0, 1) })),
      record(6n, envelope('ok')),
    ]);
    expect(result.invalid.map((i) => [i.record.offset, i.error])).toEqual([
      [1n, 'message has no value'],
      [2n, 'value is not JSON'],
      [3n, expect.stringContaining('v:') as unknown],
      [4n, 'ts or received_at is outside the storable range'],
      [5n, 'ts or received_at is outside the storable range'],
    ]);
    expect(result.unique.map((e) => e.envelope.txn)).toEqual(['ok']);
  });
});

describe('sinkRejection (LLD 3 §3.3)', () => {
  const at = Date.UTC(2026, 11, 11);

  it('mirrors a dead letter that names a tenant, with its transaction id and a 512-byte sample', () => {
    const value = envelope('txn_1', { v: 2, props: 'x'.repeat(2000) });
    expect(sinkRejection({ record: record(1n, value), error: 'v: bad' }, at)).toEqual({
      tenantId: TENANT,
      rejectedAtMs: at,
      stage: 'sink',
      reason: 'invalid_envelope',
      transactionId: 'txn_1',
      sample: JSON.stringify(value).slice(0, 512),
    });
  });

  it('leaves the transaction id empty when it is not a valid one', () => {
    const row = sinkRejection({ record: record(1n, envelope('', { v: 2 })), error: 'v' }, at);
    expect(row?.transactionId).toBe('');
  });

  it.each([
    ['no value', null],
    ['not JSON', '{'],
    ['not an object', '42'],
    ['no tenant', { v: 1 }],
    ['a tenant that is not a uuid', { tenant_id: 'acme' }],
  ])('skips a message with %s', (_label, value) => {
    expect(sinkRejection({ record: record(1n, value), error: 'x' }, at)).toBeNull();
  });
});

describe('createBackoff (LLD 3 §3.1)', () => {
  it('waits 100 ms, doubles up to 5 s, and resets after a success', () => {
    const backoff = createBackoff();
    expect(Array.from({ length: 9 }, () => backoff.failed())).toEqual([
      100, 200, 400, 800, 1600, 3200, 5000, 5000, 5000,
    ]);
    backoff.succeeded();
    expect(backoff.failed()).toBe(100);
  });

  it('stays at the cap after many failures', () => {
    const backoff = createBackoff();
    for (let i = 0; i < 100; i += 1) backoff.failed();
    expect(backoff.failed()).toBe(5000);
  });
});

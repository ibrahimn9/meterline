import { describe, expect, it } from 'vitest';

import {
  decodeEnvelope,
  decodeRejection,
  encodeEnvelope,
  encodeRejection,
  messageKey,
} from '../src/index.ts';
import { murmur2 } from './murmur2.ts';

const envelope = {
  v: 1 as const,
  tenant_id: '0193b2a0-0000-7000-8000-000000000001',
  customer_id: '0193b2a0-0000-7000-8000-000000000002',
  code: 'llm_tokens',
  ts: 1765461802418,
  txn: 'req_01JF3Q8Z7M2K',
  props: '{"q":0.30000000000000001}',
  received_at: 1765461802431,
};

describe('envelope codec', () => {
  it('round-trips an envelope, props text included', () => {
    expect(decodeEnvelope(encodeEnvelope(envelope))).toEqual({ ok: true, envelope });
  });

  it.each([
    [null, 'message has no value'],
    [Buffer.from('{'), 'value is not JSON'],
  ])('refuses %j', (value, error) => {
    expect(decodeEnvelope(value)).toEqual({ ok: false, error });
  });

  it('refuses JSON that is not a v1 envelope', () => {
    const result = decodeEnvelope(Buffer.from(JSON.stringify({ ...envelope, v: 2 })));
    expect(result.ok).toBe(false);
  });
});

describe('rejection codec', () => {
  const record = {
    v: 1 as const,
    tenant_id: '0193b2a0-0000-7000-8000-000000000001',
    rejected_at: 1765461802431,
    stage: 'ingest' as const,
    reason: 'unknown_customer' as const,
    transaction_id: 'req_1',
    sample: '{"customer_id":"nope"}',
  };

  it('round-trips a record', () => {
    expect(decodeRejection(encodeRejection(record))).toEqual({ ok: true, record });
  });

  it.each([
    [null, 'message has no value'],
    [Buffer.from('nope'), 'value is not JSON'],
  ])('refuses %j', (value, error) => {
    expect(decodeRejection(value)).toEqual({ ok: false, error });
  });

  it('refuses an unknown reason or a missing tenant', () => {
    const bad = (patch: object) =>
      decodeRejection(Buffer.from(JSON.stringify({ ...record, ...patch }))).ok;
    expect(bad({ reason: 'other' })).toBe(false);
    expect(bad({ tenant_id: 'acme' })).toBe(false);
  });
});

describe('messageKey', () => {
  it('is tenant:transaction_id (ADR-003 layer 1)', () => {
    expect(messageKey('t', 'req_1')).toBe('t:req_1');
  });
});

describe('reference murmur2', () => {
  // The cases in Kafka's UtilsTest.testMurmur2.
  it.each([
    ['21', -973932308],
    ['foobar', -790332482],
    ['a-little-bit-long-string', -985981536],
    ['a-little-bit-longer-string', -1486304829],
    ['lkjh234lh9fiuh90y23oiuhsafujhadof229phr9h19h89h8', -58897971],
    ['abc', 479470107],
  ])('matches Kafka for %j', (text, expected) => {
    expect(murmur2(Buffer.from(text))).toBe(expected);
  });
});

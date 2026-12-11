import { describe, expect, it } from 'vitest';

import { checkEvent, INGEST_LIMITS, parseJsonKeepingNumbers, readBatch } from '../src/index.ts';

const RECEIVED = Date.parse('2026-12-11T14:05:00.000Z');

/** The LLD 3 §1 example event, with overrides. */
function event(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    transaction_id: 'req_01JF3Q8Z7M2K',
    customer_external_id: 'acme-prod',
    code: 'llm_tokens',
    timestamp: '2026-12-11T14:03:22.418Z',
    properties: { model: 'large', tokens: 1200 },
    ...overrides,
  };
}

function rejection(raw: unknown) {
  const result = checkEvent(raw, RECEIVED);
  if (result.ok) throw new Error('expected a rejection');
  return result.problem;
}

describe('checkEvent', () => {
  it('accepts the LLD example and serializes properties once', () => {
    expect(checkEvent(event(), RECEIVED)).toEqual({
      ok: true,
      event: {
        transactionId: 'req_01JF3Q8Z7M2K',
        customerExternalId: 'acme-prod',
        code: 'llm_tokens',
        timestampMs: Date.parse('2026-12-11T14:03:22.418Z'),
        propertiesJson: '{"model":"large","tokens":1200}',
      },
    });
  });

  it('keeps the exact number text the client sent (LLD 3 §2.5)', () => {
    const raw = parseJsonKeepingNumbers(
      '{"transaction_id":"t1","customer_external_id":"c","code":"m",' +
        '"properties":{"q":0.30000000000000001,"n":12345678901234567891,"f":1.50}}',
    );
    const result = checkEvent(raw, RECEIVED);
    expect(result.ok && result.event.propertiesJson).toBe(
      '{"q":0.30000000000000001,"n":12345678901234567891,"f":1.50}',
    );
  });

  it('defaults a missing timestamp to the receive time', () => {
    const withoutTimestamp = event();
    delete withoutTimestamp.timestamp;
    const result = checkEvent(withoutTimestamp, RECEIVED);
    expect(result.ok && result.event.timestampMs).toBe(RECEIVED);
  });

  describe('transaction_id: 1–128 printable ASCII → invalid_schema', () => {
    it.each([
      ['empty', ''],
      ['129 characters', 'x'.repeat(129)],
      ['non-ASCII', 'réq_1'],
      ['a control character', 'req\n1'],
      ['a number', 42],
    ])('refuses %s', (_case, value) => {
      expect(rejection(event({ transaction_id: value }))).toMatchObject({
        reason: 'invalid_schema',
        transactionId: null,
      });
    });

    it('accepts 128 printable characters, spaces and symbols included', () => {
      expect(checkEvent(event({ transaction_id: `~ ${'a'.repeat(126)}` }), RECEIVED).ok).toBe(true);
    });

    it('reports a missing transaction_id as the LLD example does', () => {
      const rest = event();
      delete rest.transaction_id;
      expect(rejection(rest)).toEqual({
        reason: 'invalid_schema',
        detail: 'transaction_id is required',
        transactionId: null,
      });
    });
  });

  describe('code: ^[a-z0-9_]{1,64}$ → invalid_schema', () => {
    it.each([['LLM_tokens'], ['llm-tokens'], [''], ['a'.repeat(65)]])('refuses %j', (code) => {
      expect(rejection(event({ code }))).toMatchObject({
        reason: 'invalid_schema',
        detail: 'code must match ^[a-z0-9_]{1,64}$',
        transactionId: 'req_01JF3Q8Z7M2K',
      });
    });

    it('does not require the code to be a known metric', () => {
      expect(checkEvent(event({ code: 'not_defined_yet' }), RECEIVED).ok).toBe(true);
    });
  });

  describe('customer_external_id', () => {
    it.each([[''], ['x'.repeat(256)], ['a\u0000b'], [7]])('refuses %j as invalid_schema', (id) => {
      expect(rejection(event({ customer_external_id: id })).reason).toBe('invalid_schema');
    });

    it('counts characters, not UTF-16 units, like PostgreSQL length()', () => {
      expect(checkEvent(event({ customer_external_id: '😀'.repeat(255) }), RECEIVED).ok).toBe(true);
    });
  });

  describe('timestamp: ISO 8601 with offset, ≤ now + 5 min → invalid_timestamp (BR-12)', () => {
    it.each([
      ['no offset', '2026-12-11T14:03:22.418'],
      ['a date only', '2026-12-11'],
      ['epoch millis', 1765461802418],
      ['null', null],
      ['an impossible date', '2026-02-29T00:00:00Z'],
      ['garbage', 'yesterday'],
    ])('refuses %s', (_case, timestamp) => {
      expect(rejection(event({ timestamp }))).toMatchObject({
        reason: 'invalid_timestamp',
        transactionId: 'req_01JF3Q8Z7M2K',
      });
    });

    it('accepts an offset other than Z and converts to UTC', () => {
      const result = checkEvent(event({ timestamp: '2026-12-11T16:03:22.418+02:00' }), RECEIVED);
      expect(result.ok && result.event.timestampMs).toBe(Date.parse('2026-12-11T14:03:22.418Z'));
    });

    it('allows exactly 5 minutes of clock skew and refuses 1 ms more', () => {
      const edge = new Date(RECEIVED + INGEST_LIMITS.maxFutureSkewMs).toISOString();
      const over = new Date(RECEIVED + INGEST_LIMITS.maxFutureSkewMs + 1).toISOString();
      expect(checkEvent(event({ timestamp: edge }), RECEIVED).ok).toBe(true);
      expect(rejection(event({ timestamp: over }))).toEqual({
        reason: 'invalid_timestamp',
        detail: 'more than 5 minutes in the future',
        transactionId: 'req_01JF3Q8Z7M2K',
      });
    });
  });

  describe('properties: JSON object, ≤ 8 KB serialized, depth ≤ 5', () => {
    it.each([
      ['an array', [1]],
      ['a string', 'x'],
      ['null', null],
      ['missing', undefined],
    ])('refuses %s as invalid_schema', (_case, properties) => {
      expect(rejection(event({ properties })).reason).toBe('invalid_schema');
    });

    it('accepts an empty object', () => {
      expect(checkEvent(event({ properties: {} }), RECEIVED).ok).toBe(true);
    });

    it('allows depth 5 and refuses depth 6', () => {
      const five = { a: { b: { c: { d: [1] } } } };
      const six = { a: { b: { c: { d: [[1]] } } } };
      expect(checkEvent(event({ properties: five }), RECEIVED).ok).toBe(true);
      expect(rejection(event({ properties: six }))).toMatchObject({
        reason: 'invalid_schema',
        detail: 'properties nest deeper than 5 levels',
      });
    });

    it('allows exactly 8192 bytes and refuses 8193 as payload_too_large', () => {
      // {"p":"…"} is 8 bytes of framing; é is 2 bytes in UTF-8.
      const fits = { p: 'é'.repeat(4092) };
      const over = { p: `${'é'.repeat(4092)}x` };
      expect(checkEvent(event({ properties: fits }), RECEIVED).ok).toBe(true);
      expect(rejection(event({ properties: over }))).toMatchObject({
        reason: 'payload_too_large',
        detail: 'properties is 8193 bytes; the limit is 8192',
      });
    });

    it('checks depth without recursing through a hostile 100,000-level value', () => {
      let deep: unknown = [];
      for (let i = 0; i < 100_000; i++) deep = [deep];
      expect(rejection(event({ properties: { deep } })).reason).toBe('invalid_schema');
    });
  });

  it('refuses unknown fields so a typo such as "timestmp" is not billed at receive time', () => {
    expect(rejection(event({ timestmp: '2026-12-11T14:03:22.418Z' }))).toEqual({
      reason: 'invalid_schema',
      detail: 'unknown field timestmp',
      transactionId: 'req_01JF3Q8Z7M2K',
    });
  });

  it('reports schema problems before size and size before timestamp', () => {
    const big = { p: 'x'.repeat(9000) };
    expect(rejection(event({ code: 'BAD', properties: big, timestamp: 'x' })).reason).toBe(
      'invalid_schema',
    );
    expect(rejection(event({ properties: big, timestamp: 'x' })).reason).toBe('payload_too_large');
  });

  it.each([[null], ['text'], [[event()]]])('refuses a non-object event %j', (raw) => {
    expect(rejection(raw)).toEqual({
      reason: 'invalid_schema',
      detail: 'event must be a JSON object',
      transactionId: null,
    });
  });
});

describe('readBatch (400 cases, LLD 3 §1)', () => {
  it('returns the events of a valid batch', () => {
    expect(readBatch({ events: [event(), 'anything'] })).toEqual({
      ok: true,
      events: [event(), 'anything'],
    });
  });

  it('allows 1,000 events and refuses 1,001 or none', () => {
    expect(readBatch({ events: Array.from({ length: 1000 }, () => ({})) }).ok).toBe(true);
    expect(readBatch({ events: Array.from({ length: 1001 }, () => ({})) })).toEqual({
      ok: false,
      detail: 'events must hold 1 to 1000 events; got 1001',
    });
    expect(readBatch({ events: [] }).ok).toBe(false);
  });

  it('takes a lower configured maximum (INGEST_MAX_BATCH)', () => {
    expect(readBatch({ events: [{}, {}, {}] }, 2)).toEqual({
      ok: false,
      detail: 'events must hold 1 to 2 events; got 3',
    });
  });

  it.each([
    [[], 'body must be a JSON object'],
    [{}, 'events must be an array'],
    [{ events: {} }, 'events must be an array'],
    [{ events: [], extra: 1 }, 'unknown field extra'],
  ])('refuses %j', (body, detail) => {
    expect(readBatch(body)).toEqual({ ok: false, detail });
  });
});

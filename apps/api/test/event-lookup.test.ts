import { describe, expect, it } from 'vitest';

import type { StoredEvent, StoredRejection } from '@meterline/clickhouse';
import type { RegistryRecord } from '@meterline/db';

import { createEventLookup, isoFromClickHouse, renderLookup } from '../src/events/event-lookup.ts';
import type { EventLookupDeps } from '../src/events/event-lookup.ts';

const TENANT = '0193b2a0-0000-7000-8000-000000000001';

const record: RegistryRecord = {
  customerId: '0193b2a0-0000-7000-8000-000000000002',
  customerExternalId: 'acme-prod',
  eventTs: new Date('2026-12-03T18:00:00.000Z'),
  firstSeenAt: new Date('2026-12-03T18:00:01.250Z'),
  duplicateCount: 4,
  lastDuplicateAt: new Date('2026-12-03T18:05:00.000Z'),
};

const stored: StoredEvent = {
  code: 'llm_tokens',
  timestamp: '2026-12-03 18:00:00.000',
  properties: '{"tokens":123456789.123456789012,"model":"large"}',
  receivedAt: '2026-12-03 18:00:00.005',
  ingestedAt: '2026-12-03 18:00:01.300',
};

interface Script {
  registry?: (RegistryRecord | null)[];
  rejections?: StoredRejection[];
  ends?: Map<number, bigint>;
  watermarks?: Map<number, bigint>;
}

function deps(script: Script): EventLookupDeps & { calls: string[] } {
  const calls: string[] = [];
  const registry = [...(script.registry ?? [null, null])];
  return {
    calls,
    findRegistryEntry: () => (calls.push('registry'), Promise.resolve(registry.shift() ?? null)),
    findEvent: () => (calls.push('event'), Promise.resolve(stored)),
    findRejections: () => (calls.push('rejections'), Promise.resolve(script.rejections ?? [])),
    endOffsets: () => (calls.push('ends'), Promise.resolve(script.ends ?? new Map([[0, 5n]]))),
    readWatermarks: () => (
      calls.push('watermarks'),
      Promise.resolve(script.watermarks ?? new Map([[0, 5n]]))
    ),
  };
}

describe('event lookup (ADR-019)', () => {
  it('answers counted from the first registry read without touching Redpanda', async () => {
    const d = deps({ registry: [record] });
    expect(await createEventLookup(d).lookup(TENANT, 'evt_1')).toEqual({
      status: 'counted',
      registry: record,
      event: stored,
    });
    expect(d.calls).toEqual(['registry', 'event']);
  });

  it('reads end offsets, then watermarks, then the registry again, then rejections', async () => {
    const d = deps({});
    expect(await createEventLookup(d).lookup(TENANT, 'evt_1')).toEqual({ status: 'not_found' });
    expect(d.calls).toEqual(['registry', 'ends', 'watermarks', 'registry', 'rejections']);
  });

  it('finds an event the sink stored between the first read and the watermark read', async () => {
    const d = deps({ registry: [null, record] });
    expect((await createEventLookup(d).lookup(TENANT, 'evt_1')).status).toBe('counted');
  });

  it('answers rejected when only rejections exist, even while the sink is behind', async () => {
    const rejection: StoredRejection = {
      stage: 'sink',
      reason: 'invalid_envelope',
      rejectedAt: '2026-12-03 18:01:00.000',
    };
    const d = deps({ rejections: [rejection], watermarks: new Map([[0, 1n]]) });
    expect(await createEventLookup(d).lookup(TENANT, 'evt_1')).toEqual({
      status: 'rejected',
      rejections: [rejection],
    });
  });

  it('answers pending when any partition is behind, not_found when all caught up', async () => {
    const ends = new Map([
      [0, 5n],
      [1, 9n],
    ]);
    const behind = deps({ ends, watermarks: new Map([[0, 5n]]) });
    expect(await createEventLookup(behind).lookup(TENANT, 'evt_1')).toEqual({ status: 'pending' });
    const caughtUp = deps({
      ends,
      watermarks: new Map([
        [0, 5n],
        [1, 9n],
      ]),
    });
    expect(await createEventLookup(caughtUp).lookup(TENANT, 'evt_1')).toEqual({
      status: 'not_found',
    });
  });
});

describe('renderLookup', () => {
  it('splices the stored properties in unchanged, so long numbers keep every digit', () => {
    const body = renderLookup('evt_1', { status: 'counted', registry: record, event: stored });
    expect(body).toContain('"properties":{"tokens":123456789.123456789012,"model":"large"}');
    expect(JSON.parse(body)).toEqual({
      transaction_id: 'evt_1',
      status: 'counted',
      customer: { id: record.customerId, external_id: 'acme-prod' },
      timestamp: '2026-12-03T18:00:00.000Z',
      first_seen_at: '2026-12-03T18:00:01.250Z',
      duplicate_count: 4,
      last_duplicate_at: '2026-12-03T18:05:00.000Z',
      event: {
        code: 'llm_tokens',
        received_at: '2026-12-03T18:00:00.005Z',
        stored_at: '2026-12-03T18:00:01.300Z',
        properties: { tokens: 123456789.12345679, model: 'large' },
      },
    });
  });

  it('renders a counted event whose ClickHouse row is missing with event null', () => {
    const body = renderLookup('evt_1', {
      status: 'counted',
      registry: { ...record, duplicateCount: 0, lastDuplicateAt: null },
      event: null,
    });
    expect(JSON.parse(body)).toMatchObject({
      duplicate_count: 0,
      last_duplicate_at: null,
      event: null,
    });
  });

  it('renders pending and rejected', () => {
    expect(JSON.parse(renderLookup('e', { status: 'pending' }))).toEqual({
      transaction_id: 'e',
      status: 'pending',
    });
    expect(
      JSON.parse(
        renderLookup('e', {
          status: 'rejected',
          rejections: [
            { stage: 'ingest', reason: 'unknown_customer', rejectedAt: '2026-12-03 18:00:00.000' },
          ],
        }),
      ),
    ).toEqual({
      transaction_id: 'e',
      status: 'rejected',
      rejections: [
        { stage: 'ingest', reason: 'unknown_customer', rejected_at: '2026-12-03T18:00:00.000Z' },
      ],
    });
  });

  it('converts ClickHouse text instants to ISO 8601', () => {
    expect(isoFromClickHouse('2026-12-03 18:00:00.005')).toBe('2026-12-03T18:00:00.005Z');
  });
});

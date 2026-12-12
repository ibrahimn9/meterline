import { assembleInvoice, decimal } from '@meterline/domain';
import { describe, expect, it } from 'vitest';

import { closeJobKey, closePayloadSchema, lineRow } from '../src/close-period.ts';

const START = Date.parse('2026-11-01T00:00:00Z');
const END = Date.parse('2026-12-01T00:00:00Z');

describe('lineRow', () => {
  it('stores a tiered usage line with its breakdown and seq-1 snapshot (BR-53)', () => {
    const draft = assembleInvoice({
      period: { start: START, end: END },
      anchorDay: 1,
      planName: 'Pro',
      baseFee: decimal('0'),
      usage: [
        {
          chargeId: 'c1',
          metricVersionId: 'mv1',
          metricName: 'LLM tokens',
          config: {
            model: 'graduated',
            tiers: [
              { upTo: decimal('100'), unitPrice: decimal('0.01') },
              { upTo: null, unitPrice: decimal('0.005') },
            ],
          },
          freeUnits: decimal('0'),
          quantity: decimal('150'),
        },
      ],
      late: [],
      carried: [],
    });
    const [line] = draft.lines;
    if (!line) throw new Error('no line');
    expect(lineRow(line, new Date(START), new Map())).toEqual({
      kind: 'usage',
      description: 'LLM tokens',
      chargeId: 'c1',
      metricVersionId: 'mv1',
      quantity: '150',
      freeUnits: '0',
      billableQuantity: '150',
      amountExact: '1.25',
      amountCents: 125n,
      breakdown: [
        { from: '0', to: '100', units: '100', unit_price: '0.01', flat_fee: '0', subtotal: '1' },
        {
          from: '100',
          to: null,
          units: '50',
          unit_price: '0.005',
          flat_fee: '0',
          subtotal: '0.25',
        },
      ],
      adjustsPeriodStart: null,
      adjustsInvoiceId: null,
      snapshot: { periodStart: new Date(START), chargeId: 'c1', seq: 1, billedQuantity: '150' },
    });
  });

  it('refuses a late adjustment without a snapshot sequence', () => {
    const draft = assembleInvoice({
      period: { start: END, end: Date.parse('2027-01-01T00:00:00Z') },
      anchorDay: 1,
      planName: 'Pro',
      baseFee: decimal('0'),
      usage: [],
      late: [
        {
          chargeId: 'c1',
          metricVersionId: 'mv1',
          metricName: 'LLM tokens',
          config: { model: 'per_unit', unitPrice: decimal('1') },
          freeUnits: decimal('0'),
          billedQuantity: decimal('1'),
          currentQuantity: decimal('2'),
          period: { start: START, end: END },
          invoiceId: 'inv1',
        },
      ],
      carried: [],
    });
    const [line] = draft.lines;
    if (!line) throw new Error('no line');
    expect(() => lineRow(line, new Date(END), new Map())).toThrow(/no snapshot sequence/);
  });
});

describe('close payloads', () => {
  it('keys a close by tenant, subscription and period start (LLD 4 §4.1)', () => {
    expect(closeJobKey('t1', 's1', new Date(START))).toBe('t1:close:s1:2026-11-01T00:00:00.000Z');
  });

  it('accepts the api’s payload and the barrier fields, and nothing malformed', () => {
    const base = {
      tenantId: '01937f3c-0000-7000-8000-000000000001',
      subscriptionId: '01937f3c-0000-7000-8000-000000000002',
      periodStart: '2026-11-01T00:00:00.000Z',
    };
    expect(closePayloadSchema.safeParse(base).success).toBe(true);
    expect(
      closePayloadSchema.safeParse({ ...base, graceHours: 0, barrier: { 0: '12' } }).success,
    ).toBe(true);
    expect(closePayloadSchema.safeParse({ ...base, barrier: { 0: '-1' } }).success).toBe(false);
    expect(closePayloadSchema.safeParse({ ...base, graceHours: 73 }).success).toBe(false);
  });
});

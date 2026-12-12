import { describe, expect, it } from 'vitest';

import { assembleInvoice, Decimal, prorationFactor } from '../../src/index.ts';
import type { ChargeConfig, InvoiceInput, InvoiceLineDraft } from '../../src/index.ts';

const d = (text: string | number) => new Decimal(text);
const at = (iso: string) => Date.parse(iso);

/** LLD 6 §3 / §4: graduated LLM tokens with 100,000 free units. */
const tokens: ChargeConfig = {
  model: 'graduated',
  tiers: [
    { upTo: d('1000000'), unitPrice: d('0.000004') },
    { upTo: d('10000000'), unitPrice: d('0.000003') },
    { upTo: null, unitPrice: d('0.000002') },
  ],
};

const NOV = { start: at('2026-11-12T00:00:00Z'), end: at('2026-12-12T00:00:00Z') };
const OCT = { start: at('2026-10-12T00:00:00Z'), end: at('2026-11-12T00:00:00Z') };

function input(overrides: Partial<InvoiceInput> = {}): InvoiceInput {
  return {
    period: NOV,
    anchorDay: 12,
    planName: 'Pro',
    baseFee: d('49'),
    usage: [
      {
        chargeId: 'charge-tokens',
        metricVersionId: 'mv-2',
        metricName: 'LLM tokens',
        config: tokens,
        freeUnits: d('100000'),
        quantity: d('21450000'),
      },
    ],
    late: [],
    carried: [],
    ...overrides,
  };
}

function cents(lines: readonly InvoiceLineDraft[]) {
  return lines.map((l) => [l.kind, l.amountCents]);
}

describe('assembleInvoice (LLD 4 §4.2, LLD 6 §4)', () => {
  it('builds the LLD 6 §4 example: base fee, usage, late adjustment = €114.17', () => {
    // The adjustment in the example is €11.47; usage billed for October was 3,000,000 tokens,
    // now 6,823,333.33…: pick quantities whose tier-2 delta is exactly 11.47.
    const draft = assembleInvoice(
      input({
        late: [
          {
            chargeId: 'charge-tokens',
            metricVersionId: 'mv-2',
            metricName: 'LLM tokens',
            config: tokens,
            freeUnits: d('100000'),
            billedQuantity: d('3000000'),
            currentQuantity: d('6823333.333333'),
            period: OCT,
            invoiceId: 'inv-oct',
          },
        ],
      }),
    );
    expect(cents(draft.lines)).toEqual([
      ['base_fee', 4900n],
      ['usage', 5370n],
      ['late_adjustment', 1147n],
    ]);
    expect(draft.lines.map((l) => l.description)).toEqual([
      'Pro — base fee',
      'LLM tokens',
      'Late usage for 12 Oct – 12 Nov (LLM tokens)',
    ]);
    expect(draft).toMatchObject({
      subtotalCents: 11417n,
      totalCents: 11417n,
      carryForwardCents: 0n,
    });
  });

  it('keeps the usage breakdown and quantities of the priced line', () => {
    const usage = assembleInvoice(input()).lines[1];
    if (usage?.kind !== 'usage') throw new Error('expected a usage line');
    expect(usage.billableQuantity.toFixed()).toBe('21350000');
    expect(usage.breakdown.map((r) => r.subtotal.toFixed())).toEqual(['4', '27', '22.7']);
    expect(usage.amountExact.toFixed()).toBe('53.7');
  });

  it('prices a late adjustment across a tier boundary as price(new) − price(old) (BR-53)', () => {
    const volume: ChargeConfig = {
      model: 'volume',
      tiers: [
        { upTo: d('1000'), unitPrice: d('0.010') },
        { upTo: null, unitPrice: d('0.005') },
      ],
    };
    const draft = assembleInvoice(
      input({
        baseFee: d(0),
        usage: [],
        late: [
          {
            chargeId: 'c',
            metricVersionId: 'mv',
            metricName: 'API calls',
            config: volume,
            freeUnits: d(0),
            billedQuantity: d(1000),
            currentQuantity: d(1200),
            period: OCT,
            invoiceId: 'inv-oct',
          },
        ],
      }),
    );
    const line = draft.lines[0];
    if (line?.kind !== 'late_adjustment') throw new Error('expected an adjustment');
    // 1200 × 0.005 − 1000 × 0.010 = 6 − 10 = −4: crossing into the cheaper volume tier.
    expect(line.amountExact.toFixed()).toBe('-4');
    expect(line.quantity.toFixed()).toBe('200');
    expect(line.adjustment.billedAmountExact.toFixed()).toBe('10');
    expect(line.adjustment.currentAmountExact.toFixed()).toBe('6');
    expect(line.adjustsPeriodStart).toBe(OCT.start);
    expect(draft).toMatchObject({ subtotalCents: -400n, totalCents: 0n, carryForwardCents: -400n });
  });

  it('skips a late charge whose quantity did not change', () => {
    const draft = assembleInvoice(
      input({
        late: [
          {
            chargeId: 'charge-tokens',
            metricVersionId: 'mv-2',
            metricName: 'LLM tokens',
            config: tokens,
            freeUnits: d(0),
            billedQuantity: d('5'),
            currentQuantity: d('5.000'),
            period: OCT,
            invoiceId: 'inv-oct',
          },
        ],
      }),
    );
    expect(draft.lines.map((l) => l.kind)).toEqual(['base_fee', 'usage']);
  });

  it('carries a negative remainder in and floors the total at 0 (BR-57)', () => {
    const draft = assembleInvoice(
      input({
        carried: [
          { invoiceId: 'inv-oct', invoiceNumber: 'ACME-2026-000041', amountCents: -12000n },
        ],
      }),
    );
    expect(cents(draft.lines).at(-1)).toEqual(['carried_credit', -12000n]);
    expect(draft.lines.at(-1)?.description).toBe('Credit carried from ACME-2026-000041');
    expect(draft.lines.at(-1)?.amountExact.toFixed()).toBe('-120');
    // 49.00 + 53.70 − 120.00 = −17.30: total 0, −17.30 carried again.
    expect(draft).toMatchObject({
      subtotalCents: -1730n,
      totalCents: 0n,
      carryForwardCents: -1730n,
    });
  });

  it('rounds each line once and sums the rounded lines (BR-03)', () => {
    const perUnit = (price: string): ChargeConfig => ({ model: 'per_unit', unitPrice: d(price) });
    const draft = assembleInvoice(
      input({
        baseFee: d(0),
        usage: [
          {
            chargeId: 'a',
            metricVersionId: 'm',
            metricName: 'A',
            config: perUnit('0.005'),
            freeUnits: d(0),
            quantity: d(1),
          },
          {
            chargeId: 'b',
            metricVersionId: 'm',
            metricName: 'B',
            config: perUnit('0.005'),
            freeUnits: d(0),
            quantity: d(1),
          },
          {
            chargeId: 'c',
            metricVersionId: 'm',
            metricName: 'C',
            config: perUnit('0.015'),
            freeUnits: d(0),
            quantity: d(1),
          },
        ],
      }),
    );
    // 0.005 → 0 (half to even), twice; 0.015 → 2. Unrounded the sum would be 0.025 → 2.
    expect(cents(draft.lines)).toEqual([
      ['usage', 0n],
      ['usage', 0n],
      ['usage', 2n],
    ]);
    expect(draft.totalCents).toBe(2n);
  });

  it('omits the base fee line for a plan without one', () => {
    expect(assembleInvoice(input({ baseFee: d(0) })).lines.map((l) => l.kind)).toEqual(['usage']);
  });
});

describe('prorationFactor (BR-42, LLD 4 §3.2)', () => {
  it('is 1 for a full anchor period', () => {
    expect(prorationFactor(NOV, 12).toFixed()).toBe('1');
  });

  it('prorates a first period that starts mid-period by time', () => {
    // Anchor 12: [Nov 27, Dec 12) of the 30-day period [Nov 12, Dec 12) is 15 days.
    const factor = prorationFactor({ start: at('2026-11-27T00:00:00Z'), end: NOV.end }, 12);
    expect(factor.toFixed()).toBe('0.5');
    const draft = assembleInvoice(
      input({ period: { start: at('2026-11-27T00:00:00Z'), end: NOV.end }, usage: [] }),
    );
    expect(draft.lines[0]).toMatchObject({
      description: 'Pro — base fee (prorated)',
      amountCents: 2450n,
    });
  });

  it('prorates a period cut short by an immediate termination', () => {
    const factor = prorationFactor({ start: NOV.start, end: at('2026-11-18T00:00:00Z') }, 12);
    expect(factor.toFixed()).toBe('0.2');
  });

  it('handles a first period starting 1 ms before the anchor', () => {
    const start = at('2026-11-11T23:59:59.999Z');
    const factor = prorationFactor({ start, end: at('2026-11-12T00:00:00Z') }, 12);
    // 1 ms of the 31-day period [Oct 12, Nov 12).
    expect(factor.equals(d(1).dividedBy(31 * 86_400_000))).toBe(true);
  });

  it('uses the shortened month for anchor 31 in February', () => {
    // Anchor 31: [Jan 31, Feb 28) is 28 days; starting Feb 14 leaves 14 days.
    const factor = prorationFactor(
      { start: at('2027-02-14T00:00:00Z'), end: at('2027-02-28T00:00:00Z') },
      31,
    );
    expect(factor.toFixed()).toBe('0.5');
  });
});

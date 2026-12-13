/**
 * Invoice assembly for one subscription period (LLD 4 §4.2 steps 3–5, §3.2, §6): the base fee
 * (prorated by time for a partial period, BR-42), one line per usage charge, adjustments for late
 * events in the previous period (BR-53) and credit carried from a negative invoice (BR-57).
 * Every line is rounded once (BR-03); the total is the sum of the rounded lines, floored at 0.
 */
import { Decimal } from '../money/decimal.ts';
import { roundToCents } from '../money/money.ts';
import type { Cents } from '../money/money.ts';
import type { Period } from '../periods/periods.ts';
import { periodContaining } from '../periods/periods.ts';
import type { ChargeConfig } from '../pricing/config.ts';
import { price } from '../pricing/price.ts';
import type { BreakdownRow } from '../pricing/price.ts';

export interface UsageChargeInput {
  readonly chargeId: string;
  readonly metricVersionId: string;
  /** The metric's name, used as the line description. */
  readonly metricName: string;
  readonly config: ChargeConfig;
  readonly freeUnits: Decimal;
  /** The period aggregate from ClickHouse. */
  readonly quantity: Decimal;
}

/** One usage charge of the previous, already invoiced period (BR-53). */
export interface LateUsageInput extends Omit<UsageChargeInput, 'quantity'> {
  /** The quantity last billed for that period and charge (latest usage_snapshots row). */
  readonly billedQuantity: Decimal;
  /** The period aggregate now, late events included. */
  readonly currentQuantity: Decimal;
  readonly period: Period;
  readonly invoiceId: string;
}

/** The negative remainder of an earlier invoice of the same subscription (BR-57). */
export interface CarriedCreditInput {
  readonly invoiceId: string;
  readonly invoiceNumber: string;
  /** Negative. */
  readonly amountCents: Cents;
}

export interface InvoiceInput {
  readonly period: Period;
  readonly anchorDay: number;
  readonly planName: string;
  readonly baseFee: Decimal;
  readonly usage: readonly UsageChargeInput[];
  readonly late: readonly LateUsageInput[];
  readonly carried: readonly CarriedCreditInput[];
}

/** An adjustment's breakdown: the quantity billed before and the quantity now (BR-53). */
export interface AdjustmentBreakdown {
  readonly billedQuantity: Decimal;
  readonly billedAmountExact: Decimal;
  readonly currentQuantity: Decimal;
  readonly currentAmountExact: Decimal;
}

export type InvoiceLineDraft =
  | {
      readonly kind: 'base_fee';
      readonly description: string;
      readonly amountExact: Decimal;
      readonly amountCents: Cents;
      /** The share of the full period's base fee, 1 for a full period. */
      readonly prorationFactor: Decimal;
    }
  | {
      readonly kind: 'usage';
      readonly description: string;
      readonly chargeId: string;
      readonly metricVersionId: string;
      readonly quantity: Decimal;
      readonly freeUnits: Decimal;
      readonly billableQuantity: Decimal;
      readonly amountExact: Decimal;
      readonly amountCents: Cents;
      readonly breakdown: readonly BreakdownRow[];
    }
  | {
      readonly kind: 'late_adjustment';
      readonly description: string;
      readonly chargeId: string;
      readonly metricVersionId: string;
      /** currentQuantity − billedQuantity: the late usage (negative for corrections). */
      readonly quantity: Decimal;
      readonly freeUnits: Decimal;
      readonly amountExact: Decimal;
      readonly amountCents: Cents;
      readonly adjustment: AdjustmentBreakdown;
      readonly adjustsPeriodStart: number;
      readonly adjustsInvoiceId: string;
    }
  | {
      readonly kind: 'carried_credit';
      readonly description: string;
      readonly amountExact: Decimal;
      readonly amountCents: Cents;
      readonly adjustsInvoiceId: string;
    }
  | {
      /** Prepaid credits applied at close (ADR-028); negative. */
      readonly kind: 'wallet_credit';
      readonly description: string;
      readonly amountExact: Decimal;
      readonly amountCents: Cents;
    };

export interface InvoiceDraft {
  readonly lines: readonly InvoiceLineDraft[];
  readonly subtotalCents: Cents;
  /** max(0, subtotal) (BR-57). */
  readonly totalCents: Cents;
  /** The negative remainder to carry to the next invoice, or 0n. */
  readonly carryForwardCents: Cents;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "12 Oct" (UTC), as on the invoice in LLD 6 §4. */
function day(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getUTCDate())} ${MONTHS[d.getUTCMonth()] ?? ''}`;
}

/**
 * BR-42: the base fee times the share of the full anchor period this period covers. The full
 * period is the anchor period the period starts in, so a partial first period (from started_at)
 * and a period cut by an immediate termination are both prorated by time.
 */
export function prorationFactor(period: Period, anchorDay: number): Decimal {
  const full = periodContaining(anchorDay, period.start);
  // A first period starts inside its anchor period; a terminated one ends inside it.
  const start = Math.max(period.start, full.start);
  const end = Math.min(period.end, full.end);
  if (start === full.start && end === full.end) return new Decimal(1);
  return new Decimal(end - start).dividedBy(full.end - full.start);
}

function centsToDecimal(cents: Cents): Decimal {
  return new Decimal(cents.toString()).dividedBy(100);
}

export function assembleInvoice(input: InvoiceInput): InvoiceDraft {
  const lines: InvoiceLineDraft[] = [];

  if (!input.baseFee.isZero()) {
    const factor = prorationFactor(input.period, input.anchorDay);
    const amountExact = input.baseFee.times(factor);
    lines.push({
      kind: 'base_fee',
      description: `${input.planName} — base fee${factor.equals(1) ? '' : ' (prorated)'}`,
      amountExact,
      amountCents: roundToCents(amountExact),
      prorationFactor: factor,
    });
  }

  for (const charge of input.usage) {
    const priced = price(charge.config, charge.quantity, charge.freeUnits);
    lines.push({
      kind: 'usage',
      description: charge.metricName,
      chargeId: charge.chargeId,
      metricVersionId: charge.metricVersionId,
      quantity: priced.rawQuantity,
      freeUnits: priced.freeUnits,
      billableQuantity: priced.billableQuantity,
      amountExact: priced.amountExact,
      amountCents: priced.amountCents,
      breakdown: priced.breakdown,
    });
  }

  for (const late of input.late) {
    if (late.currentQuantity.equals(late.billedQuantity)) continue;
    // BR-53: price(original + late) − price(original), so tiers stay correct.
    const billed = price(late.config, late.billedQuantity, late.freeUnits).amountExact;
    const current = price(late.config, late.currentQuantity, late.freeUnits).amountExact;
    const amountExact = current.minus(billed);
    lines.push({
      kind: 'late_adjustment',
      description: `Late usage for ${day(late.period.start)} – ${day(late.period.end)} (${late.metricName})`,
      chargeId: late.chargeId,
      metricVersionId: late.metricVersionId,
      quantity: late.currentQuantity.minus(late.billedQuantity),
      freeUnits: late.freeUnits,
      amountExact,
      amountCents: roundToCents(amountExact),
      adjustment: {
        billedQuantity: late.billedQuantity,
        billedAmountExact: billed,
        currentQuantity: late.currentQuantity,
        currentAmountExact: current,
      },
      adjustsPeriodStart: late.period.start,
      adjustsInvoiceId: late.invoiceId,
    });
  }

  for (const credit of input.carried) {
    lines.push({
      kind: 'carried_credit',
      description: `Credit carried from ${credit.invoiceNumber}`,
      amountExact: centsToDecimal(credit.amountCents),
      amountCents: credit.amountCents,
      adjustsInvoiceId: credit.invoiceId,
    });
  }

  const subtotalCents = lines.reduce((sum, line) => sum + line.amountCents, 0n);
  return {
    lines,
    subtotalCents,
    totalCents: subtotalCents > 0n ? subtotalCents : 0n,
    carryForwardCents: subtotalCents < 0n ? subtotalCents : 0n,
  };
}

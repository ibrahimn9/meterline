/**
 * Usage priced per charge for a subscription period (FR-USG-01), and the estimated upcoming
 * invoice (FR-USG-02, LLD 4 §7): steps 2–5 of the period close (LLD 4 §4.2) without the
 * barrier and without persistence, read from the same plan version, snapshots and ClickHouse
 * aggregates the worker uses.
 */
import { queryAggregate } from '@meterline/clickhouse';
import type { ClickHouseClient } from '@meterline/clickhouse';
import {
  carriedCredits,
  latestSnapshots,
  loadBillingPlan,
  previousPeriodInvoice,
  walletLots,
} from '@meterline/db';
import type { BillingCharge, BillingPlan, Db, SubscriptionRecord } from '@meterline/db';
import {
  applyWalletCredit,
  assembleInvoice,
  decimal,
  decodeChargeConfig,
  price,
  toDecimalString,
  usableBalance,
} from '@meterline/domain';
import type {
  BreakdownRow,
  Decimal,
  InvoiceDraft,
  InvoiceLineDraft,
  LateUsageInput,
  Period,
  PricedLine,
} from '@meterline/domain';

import { euros } from '../http/money.ts';

export interface UsageDeps {
  db: Db;
  clickhouse: ClickHouseClient;
}

async function aggregate(
  deps: UsageDeps,
  tenantId: string,
  customerId: string,
  charge: BillingCharge,
  range: Period,
): Promise<Decimal> {
  const result = await queryAggregate(deps.clickhouse, {
    tenantId,
    customerId,
    metric: {
      code: charge.metricCode,
      aggregation: charge.aggregation,
      property: charge.property,
      filters: charge.filters,
    },
    fromMs: range.start,
    toMs: range.end,
  });
  return decimal(result.quantity);
}

function chargeInput(charge: BillingCharge) {
  return {
    chargeId: charge.id,
    metricVersionId: charge.metricVersionId,
    metricName: charge.metricName,
    config: decodeChargeConfig(charge.model, charge.config),
    freeUnits: decimal(charge.freeUnits),
  };
}

export interface ChargeUsage {
  charge: BillingCharge;
  priced: PricedLine;
}

/** FR-USG-01: each charge of `plan`, aggregated over `range` and priced. */
export async function chargeUsage(
  deps: UsageDeps,
  tenantId: string,
  customerId: string,
  plan: BillingPlan,
  range: Period,
): Promise<ChargeUsage[]> {
  const usage: ChargeUsage[] = [];
  for (const charge of plan.charges) {
    const input = chargeInput(charge);
    const quantity = await aggregate(deps, tenantId, customerId, charge, range);
    usage.push({ charge, priced: price(input.config, quantity, input.freeUnits) });
  }
  return usage;
}

export interface Estimate {
  plan: BillingPlan;
  draft: InvoiceDraft;
  /** The period the invoice will bill (base fee); usage is counted up to `usageTo`. */
  period: Period;
  usageTo: number;
}

/**
 * LLD 4 §7: the current period's invoice as it would look if it closed now. Usage counts up to
 * now; the base fee is the one the invoice will bill for the whole period (prorating it to now
 * would understate what the customer will owe). Late usage of the previous period and carried
 * credit appear as they will on the invoice.
 */
export async function estimateInvoice(
  deps: UsageDeps,
  tenantId: string,
  sub: SubscriptionRecord,
  nowMs: number,
): Promise<Estimate> {
  const period = { start: sub.currentPeriodStart.getTime(), end: sub.currentPeriodEnd.getTime() };
  const usageTo = Math.max(period.start + 1, Math.min(nowMs, period.end));
  const loaded = await deps.db.withTenantTx(tenantId, async (tx) => {
    const plan = await loadBillingPlan(tx, tenantId, sub.planVersionId);
    const previous = await previousPeriodInvoice(tx, tenantId, sub.id, sub.currentPeriodStart);
    const previousPlan =
      previous === null || previous.planVersionId === sub.planVersionId
        ? plan
        : await loadBillingPlan(tx, tenantId, previous.planVersionId);
    const snapshots =
      previous === null ? null : await latestSnapshots(tx, tenantId, sub.id, previous.periodStart);
    const carried = await carriedCredits(tx, tenantId, sub.id);
    const lots = await walletLots(tx, tenantId, sub.customerId);
    return { plan, previous, previousPlan, snapshots, carried, lots };
  });
  const { plan, previous, previousPlan, snapshots, carried, lots } = loaded;
  if (!plan || !previousPlan) throw new Error(`plan version of subscription ${sub.id} not found`);

  const usage = [];
  for (const charge of plan.charges) {
    const range = { start: period.start, end: usageTo };
    const quantity = await aggregate(deps, tenantId, sub.customerId, charge, range);
    usage.push({ ...chargeInput(charge), quantity });
  }
  const late: LateUsageInput[] = [];
  if (previous && snapshots) {
    const previousPeriod = {
      start: previous.periodStart.getTime(),
      end: previous.periodEnd.getTime(),
    };
    for (const charge of previousPlan.charges) {
      const billed = snapshots.get(charge.id);
      if (!billed) continue;
      late.push({
        ...chargeInput(charge),
        billedQuantity: decimal(billed.billedQuantity),
        currentQuantity: await aggregate(deps, tenantId, sub.customerId, charge, previousPeriod),
        period: previousPeriod,
        invoiceId: previous.id,
      });
    }
  }
  const assembled = assembleInvoice({
    period,
    anchorDay: sub.anchorDay,
    planName: plan.planName,
    baseFee: decimal(plan.baseFee),
    usage,
    late,
    carried: carried.map((c) => ({
      invoiceId: c.invoiceId,
      invoiceNumber: c.invoiceNumber,
      amountCents: c.remainderCents,
    })),
  });
  // ADR-028: the credit the wallet would give if the period closed now.
  const balance = usableBalance(
    lots.map((lot) => ({
      id: lot.id,
      remainingCents: lot.remainingCents,
      createdAt: lot.createdAt.getTime(),
      expiresAt: lot.expiresAt?.getTime() ?? null,
    })),
    nowMs,
  );
  const { draft } = applyWalletCredit(assembled, balance);
  return { plan, draft, period, usageTo };
}

export function renderBreakdownRow(row: BreakdownRow) {
  return {
    from: toDecimalString(row.from),
    to: row.to === null ? null : toDecimalString(row.to),
    units: toDecimalString(row.units),
    unit_price: toDecimalString(row.unitPrice),
    flat_fee: toDecimalString(row.flatFee),
    subtotal: toDecimalString(row.subtotal),
  };
}

export function renderChargeUsage({ charge, priced }: ChargeUsage) {
  return {
    charge_id: charge.id,
    metric: {
      code: charge.metricCode,
      name: charge.metricName,
      version: charge.metricVersion,
      aggregation: charge.aggregation,
    },
    model: charge.model,
    quantity: toDecimalString(priced.rawQuantity),
    free_units: toDecimalString(priced.freeUnits),
    billable_quantity: toDecimalString(priced.billableQuantity),
    breakdown: priced.breakdown.map(renderBreakdownRow),
    amount_exact: toDecimalString(priced.amountExact),
    amount_cents: priced.amountCents,
    amount: euros(priced.amountCents),
  };
}

/** An estimated line in the shape of an invoice line, without id (nothing is stored). */
export function renderDraftLine(
  line: InvoiceLineDraft,
  position: number,
  versions: ReadonlyMap<string, number>,
) {
  const common = {
    position,
    description: line.description,
    amount_exact: toDecimalString(line.amountExact),
    amount_cents: line.amountCents,
    amount: euros(line.amountCents),
  };
  switch (line.kind) {
    case 'base_fee':
      return {
        ...common,
        kind: 'base_fee' as const,
        charge_id: null,
        metric_version: null,
        quantity: null,
        free_units: null,
        billable_quantity: null,
        breakdown: [],
        adjusts_period_start: null,
        adjusts_invoice_id: null,
      };
    case 'usage':
      return {
        ...common,
        kind: 'usage' as const,
        charge_id: line.chargeId,
        metric_version: versions.get(line.metricVersionId) ?? null,
        quantity: toDecimalString(line.quantity),
        free_units: toDecimalString(line.freeUnits),
        billable_quantity: toDecimalString(line.billableQuantity),
        breakdown: line.breakdown.map(renderBreakdownRow),
        adjusts_period_start: null,
        adjusts_invoice_id: null,
      };
    case 'late_adjustment':
      return {
        ...common,
        kind: 'adjustment' as const,
        charge_id: line.chargeId,
        metric_version: versions.get(line.metricVersionId) ?? null,
        quantity: toDecimalString(line.quantity),
        free_units: toDecimalString(line.freeUnits),
        billable_quantity: null,
        breakdown: [
          {
            basis: 'billed',
            quantity: toDecimalString(line.adjustment.billedQuantity),
            amount_exact: toDecimalString(line.adjustment.billedAmountExact),
          },
          {
            basis: 'current',
            quantity: toDecimalString(line.adjustment.currentQuantity),
            amount_exact: toDecimalString(line.adjustment.currentAmountExact),
          },
        ],
        adjusts_period_start: new Date(line.adjustsPeriodStart).toISOString(),
        adjusts_invoice_id: line.adjustsInvoiceId,
      };
    case 'carried_credit':
      return {
        ...common,
        kind: 'adjustment' as const,
        charge_id: null,
        metric_version: null,
        quantity: null,
        free_units: null,
        billable_quantity: null,
        breakdown: [],
        adjusts_period_start: null,
        adjusts_invoice_id: line.adjustsInvoiceId,
      };
    case 'wallet_credit':
      return {
        ...common,
        kind: 'wallet_credit' as const,
        charge_id: null,
        metric_version: null,
        quantity: null,
        free_units: null,
        billable_quantity: null,
        breakdown: [],
        adjusts_period_start: null,
        adjusts_invoice_id: null,
      };
  }
}

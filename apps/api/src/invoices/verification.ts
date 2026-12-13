/**
 * Recomputation check (FR-INV-11, LLD 4 §8, NFR-COR-03): every line of an invoice priced again
 * from the plan version and the raw events in ClickHouse, compared with what was stored.
 *
 * Amounts are compared to the cent, from the quantity each line billed (its usage snapshot).
 * Quantities are compared with ClickHouse now: a usage line may legitimately differ when late
 * events arrived after finalization, and then a later adjustment line must cover the difference
 * exactly ("explained"), or the next invoice that would adjust it has not been closed yet
 * ("pending"). Anything else is a mismatch.
 */
import { queryAggregate } from '@meterline/clickhouse';
import type { ClickHouseClient } from '@meterline/clickhouse';
import {
  getInvoice,
  getSubscription,
  invoiceLines,
  loadBillingPlan,
  subscriptionInvoices,
  subscriptionSnapshots,
  walletConsumptionOf,
} from '@meterline/db';
import type {
  BillingCharge,
  BillingPlan,
  Db,
  InvoiceLineRecord,
  InvoiceRecord,
  SnapshotRecord,
  SubscriptionInvoice,
} from '@meterline/db';
import {
  decimal,
  decodeChargeConfig,
  price,
  prorationFactor,
  roundToCents,
} from '@meterline/domain';
import type { Cents, Decimal, Period } from '@meterline/domain';

export type LineStatus = 'match' | 'explained' | 'pending' | 'mismatch';

export interface LineCheck {
  lineId: string;
  position: number;
  kind: InvoiceLineRecord['kind'];
  status: LineStatus;
  storedAmountCents: Cents;
  expectedAmountCents: Cents | null;
  /** The cumulative quantity the line billed, from its snapshot. */
  billedQuantity: Decimal | null;
  /** The same aggregate over the raw events now. */
  currentQuantity: Decimal | null;
  /** The later adjustment line that billed the difference. */
  explainedBy: string | null;
  detail: string;
}

export interface VerificationReport {
  invoiceId: string;
  matches: boolean;
  subtotalCents: { stored: Cents; expected: Cents };
  totalCents: { stored: Cents; expected: Cents };
  lines: LineCheck[];
}

/** Everything the check reads from PostgreSQL, loaded in one tenant transaction. */
export interface VerificationData {
  invoice: InvoiceRecord;
  lines: InvoiceLineRecord[];
  anchorDay: number;
  /** Plan versions by id: the invoice's and those of the invoices its adjustments correct. */
  plans: ReadonlyMap<string, BillingPlan>;
  invoices: readonly SubscriptionInvoice[];
  snapshots: readonly SnapshotRecord[];
  /** Credits the invoice's consumption transaction took from the wallet (ADR-028). */
  walletConsumedCents: Cents;
}

/** What to aggregate for one line: its charge's metric over the period it bills. */
export interface QuantityRequest {
  lineId: string;
  charge: BillingCharge;
  period: Period;
}

function periodOf(invoice: { periodStart: Date; periodEnd: Date }): Period {
  return { start: invoice.periodStart.getTime(), end: invoice.periodEnd.getTime() };
}

/** The charge a usage or late-adjustment line priced, with the period it bills. */
function lineTarget(
  data: VerificationData,
  line: InvoiceLineRecord,
): { charge: BillingCharge; period: Period; periodStart: Date } | null {
  if (line.chargeId === null) return null;
  const billed =
    line.kind === 'adjustment'
      ? data.invoices.find((i) => i.id === line.adjustsInvoiceId)
      : data.invoice;
  if (billed === undefined) return null;
  const charge = data.plans.get(billed.planVersionId)?.charges.find((c) => c.id === line.chargeId);
  if (charge === undefined) return null;
  return { charge, period: periodOf(billed), periodStart: billed.periodStart };
}

export function quantityRequests(data: VerificationData): QuantityRequest[] {
  return data.lines.flatMap((line) => {
    const target = lineTarget(data, line);
    return target === null
      ? []
      : [{ lineId: line.id, charge: target.charge, period: target.period }];
  });
}

function amountOf(charge: BillingCharge, quantity: Decimal): Decimal {
  return price(decodeChargeConfig(charge.model, charge.config), quantity, decimal(charge.freeUnits))
    .amountExact;
}

/**
 * Compares a billed cumulative quantity with the raw events now. The latest snapshot of the
 * period is what was billed in the end; the invoice starting where the period ends is the one
 * that adjusts it (BR-53).
 */
function quantityStatus(
  data: VerificationData,
  period: Period,
  chargeId: string,
  billed: SnapshotRecord,
  current: Decimal,
): Pick<LineCheck, 'status' | 'explainedBy' | 'detail'> {
  if (decimal(billed.billedQuantity).equals(current)) {
    return { status: 'match', explainedBy: null, detail: 'quantity matches the events' };
  }
  const latest = data.snapshots
    .filter((s) => s.periodStart.getTime() === period.start && s.chargeId === chargeId)
    .at(-1);
  if (latest && latest.seq > billed.seq && decimal(latest.billedQuantity).equals(current)) {
    return {
      status: 'explained',
      explainedBy: latest.invoiceLineId,
      detail: 'late events billed by a later adjustment line',
    };
  }
  const adjuster = data.invoices.find((i) => i.periodStart.getTime() === period.end);
  if (adjuster === undefined && latest?.invoiceLineId === billed.invoiceLineId) {
    return {
      status: 'pending',
      explainedBy: null,
      detail: 'late events will be billed when the next period closes',
    };
  }
  return {
    status: 'mismatch',
    explainedBy: null,
    detail: 'the events differ from every quantity billed for this period',
  };
}

export function verify(
  data: VerificationData,
  quantities: ReadonlyMap<string, Decimal>,
): VerificationReport {
  const { invoice } = data;
  const plan = data.plans.get(invoice.planVersionId);
  const checks: LineCheck[] = data.lines.map((line) => {
    const base = {
      lineId: line.id,
      position: line.position,
      kind: line.kind,
      storedAmountCents: line.amountCents,
    };
    const fail = (detail: string): LineCheck => ({
      ...base,
      status: 'mismatch',
      expectedAmountCents: null,
      billedQuantity: null,
      currentQuantity: null,
      explainedBy: null,
      detail,
    });

    if (line.kind === 'base_fee') {
      if (plan === undefined) return fail('the plan version is missing');
      const factor = prorationFactor(periodOf(invoice), data.anchorDay);
      const expected = roundToCents(decimal(plan.baseFee).times(factor));
      return {
        ...base,
        status: expected === line.amountCents ? 'match' : 'mismatch',
        expectedAmountCents: expected,
        billedQuantity: null,
        currentQuantity: null,
        explainedBy: null,
        detail: 'base fee from the plan version, prorated by time (BR-42)',
      };
    }

    if (line.kind === 'wallet_credit') {
      // ADR-028: the line is what the close took from the wallet, entry by entry.
      const expected = -data.walletConsumedCents;
      return {
        ...base,
        status: expected === line.amountCents ? 'match' : 'mismatch',
        expectedAmountCents: expected,
        billedQuantity: null,
        currentQuantity: null,
        explainedBy: null,
        detail: 'prepaid credits taken from the wallet ledger (ADR-028)',
      };
    }

    if (line.chargeId === null) {
      // BR-57: credit carried from an earlier invoice's negative subtotal.
      const source = data.invoices.find((i) => i.id === line.adjustsInvoiceId);
      if (source === undefined) return fail('the invoice the credit came from is missing');
      return {
        ...base,
        status: source.subtotalCents === line.amountCents ? 'match' : 'mismatch',
        expectedAmountCents: source.subtotalCents,
        billedQuantity: null,
        currentQuantity: null,
        explainedBy: null,
        detail: 'credit carried from a negative subtotal (BR-57)',
      };
    }

    const target = lineTarget(data, line);
    if (target === null) return fail('the charge or the adjusted invoice is missing');
    const own = data.snapshots.find((s) => s.invoiceLineId === line.id);
    const current = quantities.get(line.id);
    if (own === undefined || current === undefined) return fail('no usage snapshot for the line');
    const billed = decimal(own.billedQuantity);
    let expected: Cents;
    if (line.kind === 'usage') {
      expected = roundToCents(amountOf(target.charge, billed));
    } else {
      // BR-53: price(new cumulative) − price(previous cumulative), rounded once.
      const previous = data.snapshots.find(
        (s) =>
          s.periodStart.getTime() === own.periodStart.getTime() &&
          s.chargeId === own.chargeId &&
          s.seq === own.seq - 1,
      );
      if (previous === undefined) return fail('the snapshot before the adjustment is missing');
      expected = roundToCents(
        amountOf(target.charge, billed).minus(
          amountOf(target.charge, decimal(previous.billedQuantity)),
        ),
      );
    }
    const quantity = quantityStatus(data, target.period, own.chargeId, own, current);
    return {
      ...base,
      ...(expected === line.amountCents
        ? quantity
        : { status: 'mismatch', explainedBy: null, detail: 'the amount differs from the pricing' }),
      expectedAmountCents: expected,
      billedQuantity: billed,
      currentQuantity: current,
    };
  });

  const expectedSubtotal = checks.reduce(
    (sum, c) => sum + (c.expectedAmountCents ?? c.storedAmountCents),
    0n,
  );
  const expectedTotal = expectedSubtotal > 0n ? expectedSubtotal : 0n;
  return {
    invoiceId: invoice.id,
    matches:
      checks.every((c) => c.status !== 'mismatch') &&
      expectedSubtotal === invoice.subtotalCents &&
      expectedTotal === invoice.totalCents,
    subtotalCents: { stored: invoice.subtotalCents, expected: expectedSubtotal },
    totalCents: { stored: invoice.totalCents, expected: expectedTotal },
    lines: checks,
  };
}

/** Loads, aggregates and checks one invoice; null when the tenant has no such invoice. */
export async function verifyInvoice(
  deps: { db: Db; clickhouse: ClickHouseClient },
  tenantId: string,
  invoiceId: string,
): Promise<VerificationReport | null> {
  const data = await deps.db.withTenantTx(tenantId, async (tx) => {
    const invoice = await getInvoice(tx, tenantId, invoiceId);
    if (invoice === null) return null;
    const subscription = await getSubscription(tx, tenantId, invoice.subscriptionId);
    if (subscription === null) return null;
    const lines = await invoiceLines(tx, tenantId, invoice.id);
    const invoices = await subscriptionInvoices(tx, tenantId, invoice.subscriptionId);
    const snapshots = await subscriptionSnapshots(tx, tenantId, invoice.subscriptionId);
    const versions = new Set([
      invoice.planVersionId,
      ...lines.flatMap((l) => {
        const adjusted = invoices.find((i) => i.id === l.adjustsInvoiceId);
        return adjusted === undefined ? [] : [adjusted.planVersionId];
      }),
    ]);
    const plans = new Map<string, BillingPlan>();
    for (const id of versions) {
      const plan = await loadBillingPlan(tx, tenantId, id);
      if (plan !== null) plans.set(id, plan);
    }
    const walletConsumedCents = await walletConsumptionOf(tx, tenantId, invoice.id);
    return {
      invoice,
      lines,
      anchorDay: subscription.anchorDay,
      plans,
      invoices,
      snapshots,
      walletConsumedCents,
    };
  });
  if (data === null) return null;
  const quantities = new Map<string, Decimal>();
  for (const request of quantityRequests(data)) {
    const aggregate = await queryAggregate(deps.clickhouse, {
      tenantId,
      customerId: data.invoice.customerId,
      metric: {
        code: request.charge.metricCode,
        aggregation: request.charge.aggregation,
        property: request.charge.property,
        filters: request.charge.filters,
      },
      fromMs: request.period.start,
      toMs: request.period.end,
    });
    quantities.set(request.lineId, decimal(aggregate.quantity));
  }
  return verify(data, quantities);
}

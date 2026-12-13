/**
 * The period close job (LLD 4 §4.2): waits for the offset barrier (LLD 3 §4), prices the period
 * from ClickHouse outside any transaction, then writes the invoice, its number, its snapshots,
 * the subscription's next period and the follow-up jobs in one tenant transaction.
 */
import { queryAggregate } from '@meterline/clickhouse';
import { invoiceEvent, subscriptionEvent, webhookBody } from '@meterline/contracts';
import type { ClickHouseClient } from '@meterline/clickhouse';
import {
  allocateInvoiceNumber,
  carriedCredits,
  emitWebhook,
  enqueueCharge,
  finalizeInvoice,
  findPeriodInvoice,
  getSubscription,
  insertConsumption,
  insertDraftInvoice,
  latestSnapshots,
  loadBillingPlan,
  lockPeriodClose,
  lockWallet,
  previousPeriodInvoice,
  readWatermarks,
  recordAudit,
  tenantBillingSettings,
  updateSubscription,
  walletLots,
} from '@meterline/db';
import type {
  BilledSnapshot,
  BillingCharge,
  BillingPlan,
  Db,
  NewInvoiceLine,
  SubscriptionChange,
  SubscriptionRecord,
  Tx,
} from '@meterline/db';
import {
  allocateCredits,
  applyWalletCredit,
  usableBalance,
  assembleInvoice,
  decimal,
  decodeChargeConfig,
  periodAfter,
  toDecimalString,
} from '@meterline/domain';
import type {
  BreakdownRow,
  Clock,
  InvoiceDraft,
  InvoiceLineDraft,
  LateUsageInput,
  Period,
  UsageChargeInput,
} from '@meterline/domain';
import { partitionsBehind, TOPICS } from '@meterline/log';
import type { OffsetReader } from '@meterline/log';
import type { Logger } from '@meterline/observability';
import type { CustomerCache } from '@meterline/redis';
import { z } from 'zod';

const SECOND_MS = 1000;
const HOUR_MS = 3_600_000;
/** LLD 3 §4: the barrier is read 10 s after the cutoff, then re-checked every 60 s. */
export const BARRIER_DELAY_MS = 10 * SECOND_MS;
export const BARRIER_RETRY_MS = 60 * SECOND_MS;
/** LLD 4 §10: alert when the sink has not caught up 30 min after the barrier was read. */
export const BARRIER_ALERT_MS = 30 * 60 * SECOND_MS;

const offsetText = z.string().regex(/^\d{1,19}$/);

export const closePayloadSchema = z.object({
  tenantId: z.uuid(),
  subscriptionId: z.uuid(),
  periodStart: z.iso.datetime(),
  /** Set by close-period-now (0); otherwise the tenant's grace hours apply. */
  graceHours: z.int().min(0).max(72).optional(),
  /** End offsets per partition, read once when the barrier was first checked. */
  barrier: z.record(z.string().regex(/^\d{1,5}$/), offsetText).optional(),
  barrierReadAt: z.iso.datetime().optional(),
});
export type ClosePayload = z.infer<typeof closePayloadSchema>;

export interface CloseDeps {
  db: Db;
  clickhouse: ClickHouseClient;
  offsets: Pick<OffsetReader, 'endOffsets'>;
  customerCache: Pick<CustomerCache, 'invalidate'>;
  clock: Clock;
  logger: Logger;
  /** The events topic the barrier waits on; tests use their own. */
  eventsTopic?: string;
}

export type CloseOutcome =
  | { kind: 'wait'; runAt: Date; payload: ClosePayload; behind: number[] }
  | { kind: 'closed'; invoiceId: string; number: string; totalCents: bigint }
  | { kind: 'already_closed'; invoiceId: string }
  | { kind: 'skipped'; reason: string };

/** The period was changed (shortened, terminated) after it was priced; price it again. */
export class StalePeriodError extends Error {
  constructor(subscriptionId: string) {
    super(`subscription ${subscriptionId} changed while its period was being priced; retrying`);
    this.name = 'StalePeriodError';
  }
}

/** graphile-worker job key of a period close, tenant prefix included (enqueue_job adds it too). */
export function closeJobKey(tenantId: string, subscriptionId: string, periodStart: Date): string {
  return `${tenantId}:close:${subscriptionId}:${periodStart.toISOString()}`;
}

export async function closePeriod(deps: CloseDeps, payload: ClosePayload): Promise<CloseOutcome> {
  const { db, clock, logger } = deps;
  const { tenantId, subscriptionId } = payload;
  const periodStart = new Date(payload.periodStart);

  const found = await db.withTenantTx(tenantId, async (tx) => ({
    subscription: await getSubscription(tx, tenantId, subscriptionId),
    invoice: await findPeriodInvoice(tx, tenantId, subscriptionId, periodStart),
    settings: await tenantBillingSettings(tx, tenantId),
  }));
  if (found.invoice) return { kind: 'already_closed', invoiceId: found.invoice.id };
  const sub = found.subscription;
  const settings = found.settings;
  if (!sub || !settings) return { kind: 'skipped', reason: 'subscription not found' };
  if (sub.currentPeriodStart.getTime() !== periodStart.getTime()) {
    return { kind: 'skipped', reason: 'the period is not the subscription’s current period' };
  }
  if (sub.status === 'pending') return { kind: 'skipped', reason: 'subscription is pending' };
  const period: Period = { start: periodStart.getTime(), end: sub.currentPeriodEnd.getTime() };

  // 1. The offset barrier (LLD 3 §4).
  const now = clock.nowMs();
  const graceHours = payload.graceHours ?? settings.graceHours;
  const cutoff = period.end + graceHours * HOUR_MS;
  let barrier = payload.barrier;
  let barrierReadAt = payload.barrierReadAt;
  if (barrier === undefined) {
    if (now < cutoff + BARRIER_DELAY_MS) {
      return { kind: 'wait', runAt: new Date(cutoff + BARRIER_DELAY_MS), payload, behind: [] };
    }
    const targets = await deps.offsets.endOffsets(deps.eventsTopic ?? TOPICS.eventsRaw);
    barrier = Object.fromEntries([...targets].map(([p, o]) => [String(p), o.toString()]));
    barrierReadAt = new Date(now).toISOString();
  }
  const targets = new Map(Object.entries(barrier).map(([p, o]) => [Number(p), BigInt(o)]));
  const topic = deps.eventsTopic ?? TOPICS.eventsRaw;
  const watermarks = await db.withTenantTx(tenantId, (tx) => readWatermarks(tx, topic));
  const behind = partitionsBehind(watermarks, targets);
  if (behind.length > 0) {
    const since = barrierReadAt === undefined ? now : Date.parse(barrierReadAt);
    if (now - since >= BARRIER_ALERT_MS) {
      logger.error(
        { alert: 'close_barrier_stalled', tenantId, subscriptionId, behind },
        'period close still waiting for the sink after 30 minutes',
      );
    }
    return {
      kind: 'wait',
      runAt: new Date(now + BARRIER_RETRY_MS),
      payload: {
        ...payload,
        barrier,
        ...(barrierReadAt === undefined ? {} : { barrierReadAt }),
      },
      behind,
    };
  }

  // 2–5. Price the period, outside any transaction.
  const priced = await price(deps, tenantId, sub, period);

  // 6. One tenant transaction.
  const closedAt = new Date(clock.nowMs());
  const result = await db.withTenantTx(tenantId, async (tx) => {
    await lockPeriodClose(tx, subscriptionId, periodStart);
    const existing = await findPeriodInvoice(tx, tenantId, subscriptionId, periodStart);
    if (existing) return { kind: 'already_closed' as const, invoiceId: existing.id };
    const current = await getSubscription(tx, tenantId, subscriptionId, { forUpdate: true });
    if (
      !current ||
      current.currentPeriodStart.getTime() !== period.start ||
      current.currentPeriodEnd.getTime() !== period.end ||
      current.planVersionId !== sub.planVersionId
    ) {
      throw new StalePeriodError(subscriptionId);
    }
    return persist(tx, tenantId, current, period, priced, settings.prefix, closedAt);
  });
  if (result.kind === 'closed') {
    // After commit: ingest re-reads the customer's acceptance window (LLD 3 §2.3).
    try {
      await deps.customerCache.invalidate(tenantId, sub.customerExternalId);
    } catch (error) {
      logger.warn({ err: error, tenantId }, 'customer cache invalidation failed; TTL applies');
    }
    if (priced.draft.carryForwardCents < 0n && result.final) {
      logger.error(
        { alert: 'credit_without_next_invoice', tenantId, invoiceId: result.invoiceId },
        'negative remainder on the final invoice needs manual handling (BR-57)',
      );
    }
    return {
      kind: 'closed',
      invoiceId: result.invoiceId,
      number: result.number,
      totalCents: result.totalCents,
    };
  }
  return result;
}

interface Priced {
  plan: BillingPlan;
  draft: InvoiceDraft;
  /** Snapshot seq of each late adjustment's (previous period, charge), keyed by charge id. */
  lateSnapshots: Map<string, { periodStart: Date; seq: number }>;
}

function usageScope(
  tenantId: string,
  customerId: string,
  charge: BillingCharge,
  period: Period,
): Parameters<typeof queryAggregate>[1] {
  return {
    tenantId,
    customerId,
    metric: {
      code: charge.metricCode,
      aggregation: charge.aggregation,
      property: charge.property,
      filters: charge.filters,
    },
    fromMs: period.start,
    toMs: period.end,
  };
}

/** A charge's config, decoded strictly: an invalid stored config fails the job (LLD 4 §10). */
function chargeInput(charge: BillingCharge) {
  return {
    chargeId: charge.id,
    metricVersionId: charge.metricVersionId,
    metricName: charge.metricName,
    config: decodeChargeConfig(charge.model, charge.config),
    freeUnits: decimal(charge.freeUnits),
  };
}

async function price(
  deps: CloseDeps,
  tenantId: string,
  sub: SubscriptionRecord,
  period: Period,
): Promise<Priced> {
  const loaded = await deps.db.withTenantTx(tenantId, async (tx) => {
    const plan = await loadBillingPlan(tx, tenantId, sub.planVersionId);
    const previous = await previousPeriodInvoice(tx, tenantId, sub.id, new Date(period.start));
    const previousPlan =
      previous === null || previous.planVersionId === sub.planVersionId
        ? plan
        : await loadBillingPlan(tx, tenantId, previous.planVersionId);
    const snapshots: Map<string, BilledSnapshot> =
      previous === null
        ? new Map<string, BilledSnapshot>()
        : await latestSnapshots(tx, tenantId, sub.id, previous.periodStart);
    const carried = await carriedCredits(tx, tenantId, sub.id);
    return { plan, previous, previousPlan, snapshots, carried };
  });
  const { plan, previous, previousPlan, snapshots, carried } = loaded;
  if (!plan || !previousPlan) throw new Error(`plan version of subscription ${sub.id} not found`);

  // 3. Usage of the period, one aggregate per charge.
  const usage: UsageChargeInput[] = [];
  for (const charge of plan.charges) {
    const aggregate = await queryAggregate(
      deps.clickhouse,
      usageScope(tenantId, sub.customerId, charge, period),
    );
    usage.push({ ...chargeInput(charge), quantity: decimal(aggregate.quantity) });
  }

  // 4. Late events of the previous, invoiced period (BR-53), against the latest snapshot.
  const late: LateUsageInput[] = [];
  const lateSnapshots = new Map<string, { periodStart: Date; seq: number }>();
  if (previous) {
    const previousPeriod = {
      start: previous.periodStart.getTime(),
      end: previous.periodEnd.getTime(),
    };
    for (const charge of previousPlan.charges) {
      const billed = snapshots.get(charge.id);
      if (!billed) continue;
      const aggregate = await queryAggregate(
        deps.clickhouse,
        usageScope(tenantId, sub.customerId, charge, previousPeriod),
      );
      late.push({
        ...chargeInput(charge),
        billedQuantity: decimal(billed.billedQuantity),
        currentQuantity: decimal(aggregate.quantity),
        period: previousPeriod,
        invoiceId: previous.id,
      });
      lateSnapshots.set(charge.id, { periodStart: previous.periodStart, seq: billed.seq + 1 });
    }
  }

  // 5. Lines and totals.
  const draft = assembleInvoice({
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
  return { plan, draft, lateSnapshots };
}

function renderRow(row: BreakdownRow) {
  return {
    from: toDecimalString(row.from),
    to: row.to === null ? null : toDecimalString(row.to),
    units: toDecimalString(row.units),
    unit_price: toDecimalString(row.unitPrice),
    flat_fee: toDecimalString(row.flatFee),
    subtotal: toDecimalString(row.subtotal),
  };
}

/** One invoice_lines row, and the usage_snapshots row it records (BR-53). */
export function lineRow(
  line: InvoiceLineDraft,
  periodStart: Date,
  lateSnapshots: ReadonlyMap<string, { periodStart: Date; seq: number }>,
): NewInvoiceLine {
  const base = {
    description: line.description,
    amountExact: toDecimalString(line.amountExact),
    amountCents: line.amountCents,
  };
  switch (line.kind) {
    case 'base_fee':
      return {
        ...base,
        kind: 'base_fee',
        chargeId: null,
        metricVersionId: null,
        quantity: null,
        freeUnits: null,
        billableQuantity: null,
        breakdown: [],
        adjustsPeriodStart: null,
        adjustsInvoiceId: null,
        snapshot: null,
      };
    case 'usage':
      return {
        ...base,
        kind: 'usage',
        chargeId: line.chargeId,
        metricVersionId: line.metricVersionId,
        quantity: toDecimalString(line.quantity),
        freeUnits: toDecimalString(line.freeUnits),
        billableQuantity: toDecimalString(line.billableQuantity),
        breakdown: line.breakdown.map(renderRow),
        adjustsPeriodStart: null,
        adjustsInvoiceId: null,
        snapshot: {
          periodStart,
          chargeId: line.chargeId,
          seq: 1,
          billedQuantity: toDecimalString(line.quantity),
        },
      };
    case 'late_adjustment': {
      const snapshot = lateSnapshots.get(line.chargeId);
      if (!snapshot) throw new Error(`no snapshot sequence for charge ${line.chargeId}`);
      const { adjustment } = line;
      return {
        ...base,
        kind: 'adjustment',
        chargeId: line.chargeId,
        metricVersionId: line.metricVersionId,
        quantity: toDecimalString(line.quantity),
        freeUnits: toDecimalString(line.freeUnits),
        billableQuantity: null,
        // BR-53: both quantities and what each prices to.
        breakdown: [
          {
            basis: 'billed',
            quantity: toDecimalString(adjustment.billedQuantity),
            amount_exact: toDecimalString(adjustment.billedAmountExact),
          },
          {
            basis: 'current',
            quantity: toDecimalString(adjustment.currentQuantity),
            amount_exact: toDecimalString(adjustment.currentAmountExact),
          },
        ],
        adjustsPeriodStart: new Date(line.adjustsPeriodStart),
        adjustsInvoiceId: line.adjustsInvoiceId,
        snapshot: {
          periodStart: snapshot.periodStart,
          chargeId: line.chargeId,
          seq: snapshot.seq,
          billedQuantity: toDecimalString(adjustment.currentQuantity),
        },
      };
    }
    case 'carried_credit':
      // BR-57: no charge, and the source invoice; carriedCredits() recognises it by that.
      return {
        ...base,
        kind: 'adjustment',
        chargeId: null,
        metricVersionId: null,
        quantity: null,
        freeUnits: null,
        billableQuantity: null,
        breakdown: [],
        adjustsPeriodStart: null,
        adjustsInvoiceId: line.adjustsInvoiceId,
        snapshot: null,
      };
    case 'wallet_credit':
      // ADR-028: the consumption transaction of this invoice holds the lots it came from.
      return {
        ...base,
        kind: 'wallet_credit',
        chargeId: null,
        metricVersionId: null,
        quantity: null,
        freeUnits: null,
        billableQuantity: null,
        breakdown: [],
        adjustsPeriodStart: null,
        adjustsInvoiceId: null,
        snapshot: null,
      };
  }
}

/** What follows a closed period (BR-43, FR-SUB-04): the next period, or the end. */
function nextState(
  sub: SubscriptionRecord,
  period: Period,
): { final: boolean; change: SubscriptionChange | null } {
  if (sub.status === 'terminated') return { final: true, change: null };
  const next = periodAfter(period.end, sub.anchorDay);
  if (sub.status === 'terminating') {
    const terminateAt = sub.terminateAt?.getTime() ?? period.end;
    if (terminateAt <= period.end) {
      return {
        final: true,
        change: { status: 'terminated', terminatedAt: new Date(period.end) },
      };
    }
    // A period cut short by close-period-now: the rest runs to the termination date.
    return {
      final: false,
      change: {
        status: 'terminating',
        currentPeriodStart: new Date(next.start),
        currentPeriodEnd: new Date(Math.min(next.end, terminateAt)),
      },
    };
  }
  return {
    final: false,
    change: {
      status: sub.status,
      currentPeriodStart: new Date(next.start),
      currentPeriodEnd: new Date(next.end),
      // ADR-029: a mid-period change ended this period; the next one runs on the new plan.
      ...(sub.nextPlanVersionId === null
        ? {}
        : { planVersionId: sub.nextPlanVersionId, nextPlanVersionId: null }),
    },
  };
}

async function persist(
  tx: Tx,
  tenantId: string,
  sub: SubscriptionRecord,
  period: Period,
  priced: Priced,
  prefix: string,
  closedAt: Date,
): Promise<{
  kind: 'closed';
  invoiceId: string;
  number: string;
  totalCents: bigint;
  final: boolean;
}> {
  const { plan } = priced;
  const periodStart = new Date(period.start);
  // FR-WAL-02 (ADR-028): prepaid credits pay what they can, read under the wallet lock so two
  // writers never spend the same credit.
  let draft = priced.draft;
  let draws: { lotId: string; cents: bigint }[] = [];
  if (draft.totalCents > 0n) {
    await lockWallet(tx, sub.customerId);
    const lots = (await walletLots(tx, tenantId, sub.customerId)).map((lot) => ({
      id: lot.id,
      remainingCents: lot.remainingCents,
      createdAt: lot.createdAt.getTime(),
      expiresAt: lot.expiresAt?.getTime() ?? null,
    }));
    const applied = applyWalletCredit(draft, usableBalance(lots, closedAt.getTime()));
    draft = applied.draft;
    draws = allocateCredits(lots, applied.appliedCents, closedAt.getTime());
  }
  const invoiceId = await insertDraftInvoice(tx, tenantId, {
    subscriptionId: sub.id,
    customerId: sub.customerId,
    planVersionId: sub.planVersionId,
    periodStart,
    periodEnd: new Date(period.end),
    currency: plan.currency,
    subtotalCents: draft.subtotalCents,
    totalCents: draft.totalCents,
    lines: draft.lines.map((line) => lineRow(line, periodStart, priced.lateSnapshots)),
  });
  await insertConsumption(tx, tenantId, {
    customerId: sub.customerId,
    invoiceId,
    draws,
    at: closedAt,
  });
  const number = await allocateInvoiceNumber(tx, {
    tenantId,
    prefix,
    year: new Date(period.end).getUTCFullYear(),
  });
  const paid = draft.totalCents === 0n;
  await finalizeInvoice(tx, tenantId, invoiceId, { number, paid, at: closedAt });

  const { final, change } = nextState(sub, period);
  if (change) {
    const after = await updateSubscription(tx, tenantId, sub.id, change);
    if (change.planVersionId !== undefined && after.planVersionId !== sub.planVersionId) {
      await recordAudit(tx, tenantId, {
        actorType: 'system',
        actorId: 'worker',
        action: 'subscription.plan_changed',
        targetType: 'subscription',
        targetId: sub.id,
        before: { plan_code: sub.planCode, plan_version: sub.planVersion },
        after: {
          plan_code: after.planCode,
          plan_version: after.planVersion,
          current_period_start: after.currentPeriodStart.toISOString(),
        },
        requestId: null,
      });
    }
    if (after.status === 'terminated' && sub.status !== 'terminated') {
      await recordAudit(tx, tenantId, {
        actorType: 'system',
        actorId: 'worker',
        action: 'subscription.terminated',
        targetType: 'subscription',
        targetId: sub.id,
        before: { status: sub.status },
        after: { status: after.status, terminated_at: after.terminatedAt?.toISOString() },
        requestId: null,
      });
      const event = subscriptionEvent('subscription.terminated', closedAt, after);
      await emitWebhook(tx, tenantId, event.type, webhookBody(event));
    }
  }

  const status = paid ? 'paid' : 'finalized';
  const source = {
    id: invoiceId,
    number,
    customerExternalId: sub.customerExternalId,
    status,
    totalCents: draft.totalCents,
    currency: plan.currency,
    periodStart,
    periodEnd: new Date(period.end),
  };
  const emit = async (type: 'invoice.created' | 'invoice.finalized' | 'invoice.paid') => {
    const event = invoiceEvent(type, closedAt, source);
    await emitWebhook(tx, tenantId, event.type, webhookBody(event));
  };
  await emit('invoice.created');
  await emit('invoice.finalized');
  if (paid) {
    await emit('invoice.paid');
  } else {
    await enqueueCharge(tx, tenantId, invoiceId, 1);
  }
  await recordAudit(tx, tenantId, {
    actorType: 'system',
    actorId: 'worker',
    action: 'invoice.finalized',
    targetType: 'invoice',
    targetId: invoiceId,
    before: null,
    after: {
      number,
      status,
      subtotal_cents: draft.subtotalCents.toString(),
      total_cents: draft.totalCents.toString(),
      period_start: periodStart.toISOString(),
      period_end: new Date(period.end).toISOString(),
    },
    requestId: null,
  });
  return { kind: 'closed', invoiceId, number, totalCents: draft.totalCents, final };
}

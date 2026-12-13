/**
 * ADR-027, FR-ALR-01 (v1.1): the cron that measures usage thresholds and sends
 * `usage.threshold_reached` once per threshold and period.
 *
 * The cross-tenant list comes from `due_usage_thresholds` (system transaction). Each tenant is
 * then read in its own transaction, measured in ClickHouse outside any transaction, and every
 * threshold reached is recorded in a tenant transaction with its webhook (outbox, ADR-022). The
 * notification's primary key makes the webhook go out once, whatever runs overlap.
 */
import { queryAggregate } from '@meterline/clickhouse';
import type { ClickHouseClient, MetricDefinition } from '@meterline/clickhouse';
import { thresholdReachedEvent, webhookBody } from '@meterline/contracts';
import {
  dueUsageThresholds,
  emitWebhook,
  findCustomer,
  getSubscription,
  loadBillingPlan,
  recordThresholdReached,
  thresholdCharge,
  thresholdsForEvaluation,
} from '@meterline/db';
import type { BillingPlan, Db, DueThreshold, ThresholdForEvaluation } from '@meterline/db';
import { decimal, resolveThreshold, thresholdReached, toDecimalString } from '@meterline/domain';
import type { Clock } from '@meterline/domain';
import type { Logger } from '@meterline/observability';

export interface ThresholdDeps {
  db: Db;
  clickhouse: ClickHouseClient;
  clock: Clock;
  logger: Logger;
}

export interface ThresholdRunReport {
  /** Thresholds measured (those with a trigger under their plan). */
  checked: number;
  /** Thresholds recorded as reached by this run; each sent one webhook. */
  reached: number;
  /** Tenants whose evaluation failed; the next run tries them again. */
  failedTenants: number;
}

interface TenantContext {
  thresholds: Map<string, ThresholdForEvaluation>;
  plans: Map<string, BillingPlan | null>;
  externalIds: Map<string, string>;
}

async function loadTenant(
  deps: ThresholdDeps,
  tenantId: string,
  due: readonly DueThreshold[],
): Promise<TenantContext> {
  return deps.db.withTenantTx(tenantId, async (tx) => {
    const thresholds = await thresholdsForEvaluation(
      tx,
      tenantId,
      due.map((d) => d.thresholdId),
    );
    const plans = new Map<string, BillingPlan | null>();
    const externalIds = new Map<string, string>();
    for (const item of due) {
      if (!plans.has(item.subscriptionId)) {
        const sub = await getSubscription(tx, tenantId, item.subscriptionId);
        plans.set(
          item.subscriptionId,
          sub === null ? null : await loadBillingPlan(tx, tenantId, sub.planVersionId),
        );
      }
      if (!externalIds.has(item.customerId)) {
        const customer = await findCustomer(tx, tenantId, { id: item.customerId });
        if (customer !== null) externalIds.set(item.customerId, customer.externalId);
      }
    }
    return {
      thresholds: new Map(thresholds.map((t) => [t.id, t])),
      plans,
      externalIds,
    };
  });
}

async function evaluateTenant(
  deps: ThresholdDeps,
  tenantId: string,
  due: readonly DueThreshold[],
  now: Date,
): Promise<{ checked: number; reached: number }> {
  const context = await loadTenant(deps, tenantId, due);
  // Several thresholds on one customer and metric share one query.
  const quantities = new Map<string, string>();
  let checked = 0;
  let reached = 0;
  for (const item of due) {
    const threshold = context.thresholds.get(item.thresholdId);
    const externalId = context.externalIds.get(item.customerId);
    // Deleted since the list was read.
    if (threshold === undefined || externalId === undefined) continue;
    const charge = thresholdCharge(
      context.plans.get(item.subscriptionId) ?? null,
      threshold.metricCode,
    );
    const resolved = resolveThreshold(threshold, charge?.freeUnits ?? null);
    if (resolved === null) continue;
    checked += 1;

    const metric: MetricDefinition =
      charge === null
        ? {
            code: threshold.metricCode,
            aggregation: threshold.latestMetric.aggregation,
            property: threshold.latestMetric.property,
            filters: threshold.latestMetric.filters,
          }
        : {
            code: charge.metricCode,
            aggregation: charge.aggregation,
            property: charge.property,
            filters: charge.filters,
          };
    const versionId = charge?.metricVersionId ?? threshold.latestMetric.versionId;
    const fromMs = item.periodStart.getTime();
    const toMs = Math.max(fromMs + 1, Math.min(now.getTime(), item.periodEnd.getTime()));
    const key = `${item.customerId}|${versionId}|${String(fromMs)}|${String(toMs)}`;
    let quantity = quantities.get(key);
    if (quantity === undefined) {
      const result = await queryAggregate(deps.clickhouse, {
        tenantId,
        customerId: item.customerId,
        metric,
        fromMs,
        toMs,
      });
      quantity = result.quantity;
      quantities.set(key, quantity);
    }
    const measured = decimal(quantity);
    if (!thresholdReached(measured, resolved)) continue;

    const trigger = toDecimalString(resolved.trigger);
    const measuredText = toDecimalString(measured);
    const recorded = await deps.db.withTenantTx(tenantId, async (tx) => {
      const added = await recordThresholdReached(tx, tenantId, {
        thresholdId: threshold.id,
        subscriptionId: item.subscriptionId,
        periodStart: item.periodStart,
        trigger,
        quantity: measuredText,
        reachedAt: now,
      });
      if (!added) return false;
      const event = thresholdReachedEvent(now, {
        thresholdId: threshold.id,
        customerId: item.customerId,
        customerExternalId: externalId,
        metricCode: threshold.metricCode,
        kind: threshold.kind,
        percent: threshold.percent === null ? null : toDecimalString(decimal(threshold.percent)),
        allowance: resolved.allowance === null ? null : toDecimalString(resolved.allowance),
        trigger,
        quantity: measuredText,
        subscriptionId: item.subscriptionId,
        periodStart: item.periodStart,
        periodEnd: item.periodEnd,
      });
      await emitWebhook(tx, tenantId, event.type, webhookBody(event));
      return true;
    });
    if (recorded) {
      reached += 1;
      deps.logger.info(
        { tenantId, thresholdId: threshold.id, customerId: item.customerId, trigger },
        'usage threshold reached',
      );
    }
  }
  return { checked, reached };
}

/** One cron run over every tenant's open thresholds. A failing tenant does not stop the others. */
export async function evaluateUsageThresholds(deps: ThresholdDeps): Promise<ThresholdRunReport> {
  const now = new Date(deps.clock.nowMs());
  const due = await deps.db.withSystemTx((tx) => dueUsageThresholds(tx, now));
  const byTenant = new Map<string, DueThreshold[]>();
  for (const item of due) {
    const list = byTenant.get(item.tenantId) ?? [];
    list.push(item);
    byTenant.set(item.tenantId, list);
  }
  const report: ThresholdRunReport = { checked: 0, reached: 0, failedTenants: 0 };
  for (const [tenantId, items] of byTenant) {
    try {
      const result = await evaluateTenant(deps, tenantId, items, now);
      report.checked += result.checked;
      report.reached += result.reached;
    } catch (error) {
      report.failedTenants += 1;
      deps.logger.error({ err: error, tenantId }, 'usage threshold evaluation failed');
    }
  }
  return report;
}

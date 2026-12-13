/**
 * graphile-worker tasks and crontab (ADR-007, tech spec §5). Cron tasks run as meterline_system
 * through the functions of migrations 0014 and 0016; per-tenant work runs as meterline_app.
 */
import { subscriptionEvent, webhookBody } from '@meterline/contracts';
import {
  addJobIfAbsent,
  billingQueue,
  disableFailingEndpoints,
  dueActivations,
  duePeriodCloses,
  emitWebhook,
  getSubscription,
  IDEMPOTENCY_WINDOW_HOURS,
  pruneIdempotencyKeys,
  updateSubscription,
} from '@meterline/db';
import type { Db } from '@meterline/db';
import type { Clock } from '@meterline/domain';
import type { Logger } from '@meterline/observability';
import type { Task, TaskList } from 'graphile-worker';

import { closeJobKey, closePayloadSchema, closePeriod } from './close-period.ts';
import type { CloseDeps } from './close-period.ts';
import { deliverPayloadSchema, deliverWebhook } from './deliver-webhook.ts';
import type { WebhookDeps } from './deliver-webhook.ts';
import { chargeInvoice, chargePayloadSchema } from './payments.ts';
import type { PaymentDeps } from './payments.ts';
import { processPayloadSchema, processStripeEvent, reconcilePayments } from './stripe-events.ts';
import { syncPayloadSchema, syncStripeCustomer } from './sync-customer.ts';
import type { StripeDeps } from './sync-customer.ts';
import type { WorkerMetrics } from './metrics.ts';
import { evaluateUsageThresholds } from './usage-thresholds.ts';
import { expireWalletCredits } from './wallets.ts';

/**
 * LLD 4 §4: period closes are scheduled every 5 minutes; keys are pruned hourly; failing webhook
 * endpoints are checked hourly; Stripe payments are reconciled daily. ADR-027: usage thresholds
 * are measured every 5 minutes. ADR-028: expired wallet credits are removed hourly.
 */
export const CRONTAB = [
  '*/5 * * * * schedule_period_closes ?max=1',
  '*/5 * * * * evaluate_usage_thresholds ?max=1',
  '17 * * * * prune_idempotency_keys ?max=1',
  '23 * * * * disable_failing_endpoints ?max=1',
  '41 * * * * expire_wallet_credits ?max=1',
  // LLD 5 §A.5: daily at 03:00 UTC.
  '0 3 * * * reconcile_payments ?max=3',
].join('\n');

/** LLD 4 §10: ClickHouse outages retry with backoff for days. */
export const CLOSE_MAX_ATTEMPTS = 25;

/**
 * BR-40: a pending subscription whose start has arrived becomes active, with its
 * subscription.started webhook in the same tenant transaction (ADR-022). Returns whether this
 * call activated it (a concurrent run or a terminate may have got there first).
 */
export async function activateSubscription(
  db: Db,
  tenantId: string,
  subscriptionId: string,
  now: Date,
): Promise<boolean> {
  return db.withTenantTx(tenantId, async (tx) => {
    const sub = await getSubscription(tx, tenantId, subscriptionId, { forUpdate: true });
    if (sub?.status !== 'pending' || sub.startedAt.getTime() > now.getTime()) return false;
    const after = await updateSubscription(tx, tenantId, sub.id, { status: 'active' });
    const event = subscriptionEvent('subscription.started', now, after);
    await emitWebhook(tx, tenantId, event.type, webhookBody(event));
    return true;
  });
}

/**
 * LLD 4 §4.1: activates subscriptions whose start arrived, then queues a close for every period
 * past its grace window. A close already queued keeps its payload (barrier targets, grace) and
 * run time: the key deduplicates.
 */
export async function schedulePeriodCloses(
  db: Db,
  now: Date,
): Promise<{ activated: number; queued: number }> {
  const due = await db.withSystemTx((tx) => dueActivations(tx, now));
  let activated = 0;
  for (const { tenantId, subscriptionId } of due) {
    if (await activateSubscription(db, tenantId, subscriptionId, now)) activated += 1;
  }
  const queued = await db.withSystemTx(async (tx) => {
    const closes = await duePeriodCloses(tx, now);
    for (const close of closes) {
      await addJobIfAbsent(tx, {
        task: 'close_period',
        payload: {
          tenantId: close.tenantId,
          subscriptionId: close.subscriptionId,
          periodStart: close.periodStart.toISOString(),
        },
        jobKey: closeJobKey(close.tenantId, close.subscriptionId, close.periodStart),
        queue: billingQueue(close.tenantId, close.subscriptionId),
        maxAttempts: CLOSE_MAX_ATTEMPTS,
      });
    }
    return closes.length;
  });
  return { activated, queued };
}

export interface TaskDeps extends CloseDeps, WebhookDeps, StripeDeps, PaymentDeps {
  db: Db;
  clock: Clock;
  logger: Logger;
  /** NFR-OBS-01 metrics; observing never changes a job's outcome. */
  metrics?: WorkerMetrics;
}

/** Records a metric; a failing metric never fails or retries a job. */
function observe(record: () => void): void {
  try {
    record();
  } catch {
    // Metrics are best effort; the job's own outcome is what counts.
  }
}

/** Times every run of `task` and records whether it completed or threw (and will be retried). */
function timed(name: string, task: Task, metrics: WorkerMetrics | undefined): Task {
  if (!metrics) return task;
  return async (payload, helpers) => {
    const started = performance.now();
    const seconds = () => (performance.now() - started) / 1000;
    try {
      const result = await task(payload, helpers);
      observe(() => {
        metrics.job(name, 'completed', seconds());
      });
      return result;
    } catch (error) {
      observe(() => {
        metrics.job(name, 'failed', seconds());
      });
      throw error;
    }
  };
}

export function closePeriodTask(deps: TaskDeps): Task {
  return async (raw, helpers) => {
    const parsed = closePayloadSchema.safeParse(raw);
    if (!parsed.success) {
      // A malformed payload never becomes valid: log it and let the job complete.
      deps.logger.error({ alert: 'invalid_job_payload', task: 'close_period' }, 'dropped');
      return;
    }
    const payload = parsed.data;
    const outcome = await closePeriod(deps, payload);
    observe(() => {
      deps.metrics?.periodClose(outcome.kind);
      if (outcome.kind === 'closed') {
        // A close that passed the barrier on its first check waited 0 s.
        const firstCheck = payload.barrierReadAt;
        const waited =
          firstCheck === undefined ? 0 : (deps.clock.nowMs() - Date.parse(firstCheck)) / 1000;
        deps.metrics?.barrierWait(waited);
      }
    });
    const context = { tenantId: payload.tenantId, subscriptionId: payload.subscriptionId };
    switch (outcome.kind) {
      case 'wait':
        // Same key: graphile-worker detaches it from this running job and queues a new one.
        await helpers.addJob('close_period', outcome.payload, {
          jobKey: closeJobKey(
            payload.tenantId,
            payload.subscriptionId,
            new Date(payload.periodStart),
          ),
          queueName: billingQueue(payload.tenantId, payload.subscriptionId),
          runAt: outcome.runAt,
          maxAttempts: CLOSE_MAX_ATTEMPTS,
        });
        deps.logger.info(
          { ...context, runAt: outcome.runAt.toISOString(), behind: outcome.behind },
          'period close waiting for the barrier',
        );
        return;
      case 'closed':
        deps.logger.info(
          { ...context, invoiceId: outcome.invoiceId, number: outcome.number },
          'period closed',
        );
        return;
      case 'already_closed':
        deps.logger.info({ ...context, invoiceId: outcome.invoiceId }, 'period already closed');
        return;
      case 'skipped':
        deps.logger.warn({ ...context, reason: outcome.reason }, 'period close skipped');
        return;
    }
  };
}

/** LLD 5 §B.4. Throws only on database errors, which graphile-worker retries. */
export function deliverWebhookTask(deps: TaskDeps): Task {
  return async (raw) => {
    const parsed = deliverPayloadSchema.safeParse(raw);
    if (!parsed.success) {
      deps.logger.error({ alert: 'invalid_job_payload', task: 'deliver_webhook' }, 'dropped');
      return;
    }
    const outcome = await deliverWebhook(deps, parsed.data);
    observe(() => deps.metrics?.webhookAttempt(outcome.kind));
    const context = { ...parsed.data, outcome: outcome.kind };
    if (outcome.kind === 'dead_lettered') {
      // NFR-OBS-03: any dead-letter is alerted.
      deps.logger.error({ ...context, alert: 'webhook_dead_lettered' }, 'webhook dead-lettered');
    } else if (outcome.kind === 'gone') {
      deps.logger.warn(context, 'endpoint answered 410 and is disabled');
    } else {
      deps.logger.info(context, 'webhook attempt');
    }
  };
}

/** LLD 5 §A.1. A Stripe outage throws: graphile-worker retries with backoff, same key. */
export function syncStripeCustomerTask(deps: TaskDeps): Task {
  return async (raw) => {
    const parsed = syncPayloadSchema.safeParse(raw);
    if (!parsed.success) {
      deps.logger.error({ alert: 'invalid_job_payload', task: 'sync_stripe_customer' }, 'dropped');
      return;
    }
    const outcome = await syncStripeCustomer(deps, parsed.data);
    deps.logger.info({ ...parsed.data, ...outcome }, 'stripe customer synced');
  };
}

/**
 * LLD 5 §A.2. A Stripe outage throws and graphile-worker retries with the same idempotency key;
 * the last of those runs raises an alert, and the daily reconciliation repairs what Stripe did.
 */
export function chargeInvoiceTask(deps: TaskDeps): Task {
  return async (raw, helpers) => {
    const parsed = chargePayloadSchema.safeParse(raw);
    if (!parsed.success) {
      deps.logger.error({ alert: 'invalid_job_payload', task: 'charge_invoice' }, 'dropped');
      return;
    }
    try {
      const outcome = await chargeInvoice(deps, parsed.data);
      observe(() =>
        deps.metrics?.charge(outcome.kind === 'applied' ? outcome.result.kind : outcome.kind),
      );
      deps.logger.info({ ...parsed.data, outcome }, 'charge attempt');
    } catch (error) {
      if (helpers.job.attempts >= helpers.job.max_attempts) {
        deps.logger.error(
          { ...parsed.data, err: error, alert: 'charge_stuck' },
          'charge gave up after its last retry',
        );
      }
      throw error;
    }
  };
}

/** LLD 5 §A.4. Stripe outages and database errors throw, and graphile-worker retries. */
export function processStripeEventTask(deps: TaskDeps): Task {
  return async (raw) => {
    const parsed = processPayloadSchema.safeParse(raw);
    if (!parsed.success) {
      deps.logger.error({ alert: 'invalid_job_payload', task: 'process_stripe_event' }, 'dropped');
      return;
    }
    const outcome = await processStripeEvent(deps, parsed.data);
    if (outcome.kind === 'unprocessable') {
      deps.logger.error(
        { ...parsed.data, error: outcome.error, alert: 'stripe_event_unprocessable' },
        'stripe event closed without effect',
      );
    } else if (outcome.kind === 'payment' && outcome.result.kind === 'paid_after_void') {
      // A voided invoice was collected: the tenant refunds it in Stripe (no refunds in v1).
      deps.logger.error({ ...parsed.data, alert: 'paid_after_void' }, 'voided invoice paid');
    } else {
      deps.logger.info({ ...parsed.data, outcome }, 'stripe event processed');
    }
  };
}

export function createTaskList(deps: TaskDeps): TaskList {
  const tasks: Record<string, Task> = {
    charge_invoice: chargeInvoiceTask(deps),
    process_stripe_event: processStripeEventTask(deps),
    close_period: closePeriodTask(deps),
    deliver_webhook: deliverWebhookTask(deps),
    sync_stripe_customer: syncStripeCustomerTask(deps),
    disable_failing_endpoints: async () => {
      const disabled = await deps.db.withSystemTx((tx) =>
        disableFailingEndpoints(tx, new Date(deps.clock.nowMs())),
      );
      for (const endpoint of disabled) {
        deps.logger.warn(endpoint, 'webhook endpoint failing for 5 days is disabled');
      }
    },
    schedule_period_closes: async () => {
      const result = await schedulePeriodCloses(deps.db, new Date(deps.clock.nowMs()));
      if (result.activated > 0 || result.queued > 0) {
        deps.logger.info(result, 'period closes scheduled');
      }
    },
    reconcile_payments: async () => {
      const report = await reconcilePayments(deps);
      observe(() => deps.metrics?.paymentsRepaired(report.repaired.length));
      for (const repair of report.repaired) {
        // A missed webhook: repaired, but someone should know (LLD 5 §A.5).
        deps.logger.warn({ ...repair, alert: 'payment_repaired' }, 'payment state repaired');
      }
      deps.logger.info(
        { seen: report.seen, repaired: report.repaired.length },
        'payments reconciled',
      );
    },
    evaluate_usage_thresholds: async () => {
      const report = await evaluateUsageThresholds(deps);
      if (report.reached > 0 || report.failedTenants > 0) {
        deps.logger.info(report, 'usage thresholds evaluated');
      }
    },
    expire_wallet_credits: async () => {
      const report = await expireWalletCredits(deps);
      if (report.expiredLots > 0 || report.failed > 0) {
        deps.logger.info(
          { ...report, expiredCents: report.expiredCents.toString() },
          'wallet credits expired',
        );
      }
    },
    prune_idempotency_keys: async () => {
      const before = new Date(deps.clock.nowMs() - IDEMPOTENCY_WINDOW_HOURS * 3_600_000);
      const pruned = await deps.db.withSystemTx((tx) => pruneIdempotencyKeys(tx, before));
      if (pruned > 0) deps.logger.info({ pruned }, 'idempotency keys pruned');
    },
  };
  return Object.fromEntries(
    Object.entries(tasks).map(([name, task]) => [name, timed(name, task, deps.metrics)]),
  );
}

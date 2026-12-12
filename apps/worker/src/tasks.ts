/**
 * graphile-worker tasks and crontab (ADR-007, tech spec §5). Cron tasks run as meterline_system
 * through the functions of migration 0014; per-tenant work runs as meterline_app.
 */
import {
  activateDueSubscriptions,
  addJobIfAbsent,
  billingQueue,
  duePeriodCloses,
  IDEMPOTENCY_WINDOW_HOURS,
  pruneIdempotencyKeys,
} from '@meterline/db';
import type { Db } from '@meterline/db';
import type { Clock } from '@meterline/domain';
import type { Logger } from '@meterline/observability';
import type { Task, TaskList } from 'graphile-worker';

import { closeJobKey, closePayloadSchema, closePeriod } from './close-period.ts';
import type { CloseDeps } from './close-period.ts';

/** LLD 4 §4: period closes are scheduled every 5 minutes; keys are pruned hourly. */
export const CRONTAB = [
  '*/5 * * * * schedule_period_closes ?max=1',
  '17 * * * * prune_idempotency_keys ?max=1',
].join('\n');

/** LLD 4 §10: ClickHouse outages retry with backoff for days. */
export const CLOSE_MAX_ATTEMPTS = 25;

/**
 * LLD 4 §4.1: activates subscriptions whose start arrived, then queues a close for every period
 * past its grace window. A close already queued keeps its payload (barrier targets, grace) and
 * run time: the key deduplicates.
 */
export async function schedulePeriodCloses(
  db: Db,
  now: Date,
): Promise<{ activated: number; queued: number }> {
  return db.withSystemTx(async (tx) => {
    const activated = await activateDueSubscriptions(tx, now);
    const due = await duePeriodCloses(tx, now);
    for (const close of due) {
      await addJobIfAbsent(tx, {
        task: 'close_period',
        payload: {
          tenantId: close.tenantId,
          subscriptionId: close.subscriptionId,
          periodStart: close.periodStart.toISOString(),
        },
        jobKey: closeJobKey(close.tenantId, close.subscriptionId, close.periodStart),
        queue: billingQueue(close.tenantId),
        maxAttempts: CLOSE_MAX_ATTEMPTS,
      });
    }
    return { activated, queued: due.length };
  });
}

export interface TaskDeps extends CloseDeps {
  db: Db;
  clock: Clock;
  logger: Logger;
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
          queueName: billingQueue(payload.tenantId),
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

export function createTaskList(deps: TaskDeps): TaskList {
  return {
    close_period: closePeriodTask(deps),
    schedule_period_closes: async () => {
      const result = await schedulePeriodCloses(deps.db, new Date(deps.clock.nowMs()));
      if (result.activated > 0 || result.queued > 0) {
        deps.logger.info(result, 'period closes scheduled');
      }
    },
    prune_idempotency_keys: async () => {
      const before = new Date(deps.clock.nowMs() - IDEMPOTENCY_WINDOW_HOURS * 3_600_000);
      const pruned = await deps.db.withSystemTx((tx) => pruneIdempotencyKeys(tx, before));
      if (pruned > 0) deps.logger.info({ pruned }, 'idempotency keys pruned');
    },
  };
}

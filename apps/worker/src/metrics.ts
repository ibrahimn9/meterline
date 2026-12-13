/**
 * Worker metrics (NFR-OBS-01, tech spec §9 "Billing" and "Payments & webhooks" panels): job
 * durations and outcomes, period closes, the barrier wait, charges and webhook attempts, and the
 * job queue by task and state.
 */
import type { JobStateCount } from '@meterline/db';
import { Counter, Gauge, Histogram, LATENCY_BUCKETS } from '@meterline/observability';
import type { Registry } from '@meterline/observability';

export interface WorkerMetrics {
  job(task: string, outcome: 'completed' | 'failed', seconds: number): void;
  periodClose(outcome: 'closed' | 'wait' | 'already_closed' | 'skipped'): void;
  /** A finished close: seconds from its first barrier check, 0 when that check passed. */
  barrierWait(seconds: number): void;
  /** Payment states the daily reconciliation repaired (each one a missed Stripe webhook). */
  paymentsRepaired(count: number): void;
  charge(outcome: string): void;
  webhookAttempt(outcome: string): void;
}

/** Jobs can run for minutes (a close waits on ClickHouse); the latency buckets stop at 10 s. */
const JOB_BUCKETS = [...LATENCY_BUCKETS, 30, 60, 300];
/** The barrier wait is minutes to hours (LLD 3 §4: retried every minute, alert at 30 min). */
const BARRIER_BUCKETS = [60, 120, 300, 600, 1800, 3600, 7200, 14_400];

export function createWorkerMetrics(
  registry: Registry,
  readJobs: () => Promise<JobStateCount[]>,
  onJobsError: (error: unknown) => void,
): WorkerMetrics {
  const jobs = new Histogram({
    name: 'worker_job_duration_seconds',
    help: 'Duration of one job run, by task and outcome (failed runs are retried).',
    labelNames: ['task', 'outcome'],
    buckets: JOB_BUCKETS,
    registers: [registry],
  });
  const closes = new Counter({
    name: 'worker_period_closes_total',
    help: 'Period close job runs by outcome (closed, wait, already_closed, skipped).',
    labelNames: ['outcome'],
    registers: [registry],
  });
  const barrier = new Histogram({
    name: 'worker_close_barrier_wait_seconds',
    help: 'Per finished close: seconds from the first offset-barrier check; 0 when it passed at once.',
    buckets: BARRIER_BUCKETS,
    registers: [registry],
  });
  const repairs = new Counter({
    name: 'worker_payments_repaired_total',
    help: 'Payment states the daily reconciliation with Stripe repaired (LLD 5 §A.5).',
    registers: [registry],
  });
  const charges = new Counter({
    name: 'worker_charge_attempts_total',
    help: 'Charge job runs by outcome (paid, failed, pending, no_payment_method, covered, …).',
    labelNames: ['outcome'],
    registers: [registry],
  });
  const webhooks = new Counter({
    name: 'worker_webhook_attempts_total',
    help: 'Webhook delivery job runs by outcome (delivered, retrying, dead_lettered, gone, …).',
    labelNames: ['outcome'],
    registers: [registry],
  });
  const queue: Gauge<'task' | 'state'> = new Gauge({
    name: 'worker_jobs',
    help: 'Jobs in the queue by task and state (queued, running, failed), read at scrape time.',
    labelNames: ['task', 'state'],
    registers: [registry],
    async collect() {
      let counts: JobStateCount[] | null;
      try {
        counts = await readJobs();
      } catch (error) {
        onJobsError(error);
        counts = null;
      }
      queue.reset();
      for (const row of counts ?? []) queue.set({ task: row.task, state: row.state }, row.count);
    },
  });

  return {
    job(task, outcome, seconds) {
      jobs.observe({ task, outcome }, seconds);
    },
    periodClose(outcome) {
      closes.inc({ outcome });
    },
    barrierWait(seconds) {
      barrier.observe(seconds);
    },
    paymentsRepaired(count) {
      repairs.inc(count);
    },
    charge(outcome) {
      charges.inc({ outcome });
    },
    webhookAttempt(outcome) {
      webhooks.inc({ outcome });
    },
  };
}

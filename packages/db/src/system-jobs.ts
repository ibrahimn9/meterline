/**
 * The worker's cross-tenant side (ADR-020, LLD 4 §4.1). Every function here takes a transaction
 * opened by `withSystemTx` (meterline_system), which reaches tenant rows only through the
 * SECURITY DEFINER functions of migrations 0014 and 0016 and queues jobs directly in graphile-worker.
 */
import type { Tx } from './tx.ts';

export interface DueClose {
  tenantId: string;
  subscriptionId: string;
  periodStart: Date;
  periodEnd: Date;
}

/** LLD 4 §4.1: active or terminating periods past their grace window, with no invoice yet. */
export async function duePeriodCloses(tx: Tx, now: Date): Promise<DueClose[]> {
  const { rows } = await tx.query<{
    tenant_id: string;
    subscription_id: string;
    period_start: Date;
    period_end: Date;
  }>('SELECT tenant_id, subscription_id, period_start, period_end FROM due_period_closes($1)', [
    now,
  ]);
  return rows.map((row) => ({
    tenantId: row.tenant_id,
    subscriptionId: row.subscription_id,
    periodStart: row.period_start,
    periodEnd: row.period_end,
  }));
}

/**
 * BR-40: pending subscriptions whose start has arrived. Each is activated in its own tenant
 * transaction, with its subscription.started webhook (ADR-022).
 */
export async function dueActivations(
  tx: Tx,
  now: Date,
): Promise<{ tenantId: string; subscriptionId: string }[]> {
  const { rows } = await tx.query<{ tenant_id: string; subscription_id: string }>(
    'SELECT tenant_id, subscription_id FROM due_activations($1)',
    [now],
  );
  return rows.map((row) => ({ tenantId: row.tenant_id, subscriptionId: row.subscription_id }));
}

/** LLD 5 §B.6: disables endpoints failing for 5 days; returns those disabled. */
export async function disableFailingEndpoints(
  tx: Tx,
  now: Date,
): Promise<{ tenantId: string; endpointId: string }[]> {
  const { rows } = await tx.query<{ tenant_id: string; endpoint_id: string }>(
    'SELECT tenant_id, endpoint_id FROM disable_failing_endpoints($1)',
    [now],
  );
  return rows.map((row) => ({ tenantId: row.tenant_id, endpointId: row.endpoint_id }));
}

/** LLD 6 §1: deletes Idempotency-Key rows created before `before`. Returns how many. */
export async function pruneIdempotencyKeys(tx: Tx, before: Date): Promise<number> {
  const { rows } = await tx.query<{ n: number }>('SELECT prune_idempotency_keys($1) AS n', [
    before,
  ]);
  return rows[0]?.n ?? 0;
}

export interface SystemJob {
  task: string;
  payload: Record<string, unknown>;
  /** The full graphile-worker job key, tenant prefix included (no enqueue_job prefixing here). */
  jobKey: string;
  queue?: string;
  runAt?: Date;
  maxAttempts?: number;
}

/**
 * Queues a job unless one with the same key already exists, running or not. The scheduler uses
 * this: a queued close may carry barrier targets or a later run time that must not be replaced.
 */
export async function addJobIfAbsent(tx: Tx, job: SystemJob): Promise<void> {
  await tx.query(
    `SELECT graphile_worker.add_job(
       identifier => $1, payload => $2::json, queue_name => $3, run_at => $4,
       max_attempts => $5, job_key => $6, job_key_mode => 'unsafe_dedupe')`,
    [
      job.task,
      JSON.stringify(job.payload),
      job.queue ?? null,
      job.runAt ?? null,
      job.maxAttempts ?? 25,
      job.jobKey,
    ],
  );
}

export interface JobStateCount {
  task: string;
  /** running: locked by a worker; failed: out of attempts; queued: waiting to run (or retry). */
  state: 'queued' | 'running' | 'failed';
  count: number;
}

/**
 * Jobs per task and state, for the worker's metrics (tech spec §9 "close jobs pending/running/
 * failed"). Reads graphile-worker's public `jobs` view; meterline_system has every row (ADR-020).
 */
export async function countJobsByState(tx: Tx): Promise<JobStateCount[]> {
  const { rows } = await tx.query<{ task: string; state: JobStateCount['state']; count: number }>(
    `SELECT task_identifier AS task,
            CASE WHEN locked_at IS NOT NULL THEN 'running'
                 WHEN attempts >= max_attempts THEN 'failed'
                 ELSE 'queued' END AS state,
            count(*)::int AS count
       FROM graphile_worker.jobs
      GROUP BY 1, 2
      ORDER BY 1, 2`,
  );
  return rows;
}

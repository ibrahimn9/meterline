/**
 * The transactional outbox (ADR-007): a job enqueued here commits or rolls back with the tenant
 * transaction it runs in. Only the tasks enqueue_job (migration 0016) allows can be queued, and
 * every payload carries its tenant.
 */
import type { Tx } from './tx.ts';

export type TenantJobTask =
  'close_period' | 'charge_invoice' | 'deliver_webhook' | 'sync_stripe_customer';

export interface JobRequest {
  task: TenantJobTask;
  /** Must name the transaction's tenant; enqueue_job refuses anything else. */
  payload: { tenantId: string } & Record<string, unknown>;
  runAt?: Date;
  /** Deduplicates (graphile-worker job_key); prefixed with the tenant id by enqueue_job. */
  jobKey?: string;
  /** Jobs of one queue run one at a time, in order (tech spec §5: billing per tenant). */
  queue?: string;
  maxAttempts?: number;
}

export async function enqueueJob(tx: Tx, job: JobRequest): Promise<void> {
  await tx.query('SELECT enqueue_job($1, $2::jsonb, $3, $4, $5, $6)', [
    job.task,
    JSON.stringify(job.payload),
    job.runAt ?? null,
    job.jobKey ?? null,
    job.queue ?? null,
    job.maxAttempts ?? 25,
  ]);
}

/** Tech spec §5: billing work of one tenant runs serially. */
export function billingQueue(tenantId: string): string {
  return `billing:${tenantId}`;
}

/** LLD 4 §9: removes this tenant's job with `jobKey` (tenant-prefixed by cancel_job, ADR-021). */
export async function cancelJob(tx: Tx, jobKey: string): Promise<void> {
  await tx.query('SELECT cancel_job($1)', [jobKey]);
}

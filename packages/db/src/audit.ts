/** The append-only audit log (LLD 1 §3.9, FR-AUD-01/02): the app role may only INSERT and SELECT. */
import type { Tx } from './tx.ts';

export interface AuditEntry {
  actorType: 'user' | 'api_key' | 'system';
  actorId: string;
  /** `<target_type>.<verb>`, e.g. 'plan.created', 'invoice.voided'. */
  action: string;
  targetType: string;
  targetId: string;
  before: unknown;
  after: unknown;
  requestId: string | null;
}

/** Inside the transaction of the change it records, so the entry commits with it or not at all. */
export async function recordAudit(tx: Tx, tenantId: string, entry: AuditEntry): Promise<void> {
  await tx.query(
    `INSERT INTO audit_log
       (tenant_id, actor_type, actor_id, action, target_type, target_id, before, after, request_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9)`,
    [
      tenantId,
      entry.actorType,
      entry.actorId,
      entry.action,
      entry.targetType,
      entry.targetId,
      entry.before === null ? null : JSON.stringify(entry.before),
      entry.after === null ? null : JSON.stringify(entry.after),
      entry.requestId,
    ],
  );
}

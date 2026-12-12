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

export interface AuditRecord {
  id: string;
  actorType: 'user' | 'api_key' | 'system';
  actorId: string;
  action: string;
  targetType: string;
  targetId: string;
  before: unknown;
  after: unknown;
  requestId: string | null;
  createdAt: Date;
}

interface AuditRow {
  id: string;
  actor_type: 'user' | 'api_key' | 'system';
  actor_id: string;
  action: string;
  target_type: string;
  target_id: string;
  before: unknown;
  after: unknown;
  request_id: string | null;
  created_at: Date;
}

/**
 * FR-AUD-02, LLD 6 §2: newest first by the identity column, so a page boundary never splits
 * entries written in the same instant. ORDER BY names the table's column: the bare alias would
 * sort the text it is returned as ('11' < '5'). `after` is the last id of the previous page.
 */
export async function listAuditLog(
  tx: Tx,
  tenantId: string,
  filter: { targetType: string | null; targetId: string | null },
  page: { after: string | null; limit: number },
): Promise<{ entries: AuditRecord[]; hasMore: boolean }> {
  const { rows } = await tx.query<AuditRow>(
    `SELECT id::text, actor_type, actor_id, action, target_type, target_id, before, after,
            request_id, created_at
       FROM audit_log
      WHERE tenant_id = $1
        AND ($2::text IS NULL OR target_type = $2)
        AND ($3::text IS NULL OR target_id = $3)
        AND ($4::bigint IS NULL OR id < $4)
      ORDER BY audit_log.id DESC LIMIT $5`,
    [tenantId, filter.targetType, filter.targetId, page.after, page.limit + 1],
  );
  return {
    entries: rows.slice(0, page.limit).map((r) => ({
      id: r.id,
      actorType: r.actor_type,
      actorId: r.actor_id,
      action: r.action,
      targetType: r.target_type,
      targetId: r.target_id,
      before: r.before,
      after: r.after,
      requestId: r.request_id,
      createdAt: r.created_at,
    })),
    hasMore: rows.length > page.limit,
  };
}

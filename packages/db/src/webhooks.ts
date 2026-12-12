/**
 * Outgoing webhooks (LLD 1 §3.8, LLD 5 Part B, ADR-022): endpoints and their secrets, the
 * emitter that writes a message and its deliveries in the caller's transaction, and the
 * delivery log.
 */
import { enqueueJob } from './jobs.ts';
import type { Tx } from './tx.ts';

export type EndpointStatus = 'enabled' | 'disabled';

export interface EndpointRecord {
  id: string;
  url: string;
  eventTypes: string[];
  status: EndpointStatus;
  disabledReason: string | null;
  createdAt: Date;
}

interface EndpointRow {
  id: string;
  url: string;
  event_types: string[];
  status: EndpointStatus;
  disabled_reason: string | null;
  created_at: Date;
}

const endpoint = (row: EndpointRow): EndpointRecord => ({
  id: row.id,
  url: row.url,
  eventTypes: row.event_types,
  status: row.status,
  disabledReason: row.disabled_reason,
  createdAt: row.created_at,
});

const ENDPOINT_COLUMNS = 'id, url, event_types, status, disabled_reason, created_at';

export async function insertEndpoint(
  tx: Tx,
  tenantId: string,
  input: { url: string; eventTypes: readonly string[] },
): Promise<EndpointRecord> {
  const { rows } = await tx.query<EndpointRow>(
    `INSERT INTO webhook_endpoints (tenant_id, url, event_types) VALUES ($1, $2, $3)
     RETURNING ${ENDPOINT_COLUMNS}`,
    [tenantId, input.url, input.eventTypes],
  );
  return endpoint(rows[0] as EndpointRow);
}

/** A live (not deleted) endpoint; `forUpdate` locks it for a change. */
export async function getEndpoint(
  tx: Tx,
  tenantId: string,
  id: string,
  options: { forUpdate?: boolean } = {},
): Promise<EndpointRecord | null> {
  const { rows } = await tx.query<EndpointRow>(
    `SELECT ${ENDPOINT_COLUMNS} FROM webhook_endpoints
     WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL
     ${options.forUpdate === true ? 'FOR UPDATE' : ''}`,
    [tenantId, id],
  );
  return rows[0] === undefined ? null : endpoint(rows[0]);
}

export async function listEndpoints(tx: Tx, tenantId: string): Promise<EndpointRecord[]> {
  const { rows } = await tx.query<EndpointRow>(
    `SELECT ${ENDPOINT_COLUMNS} FROM webhook_endpoints
     WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY id`,
    [tenantId],
  );
  return rows.map(endpoint);
}

export async function updateEndpoint(
  tx: Tx,
  tenantId: string,
  id: string,
  change: { url?: string; eventTypes?: readonly string[]; status?: EndpointStatus },
): Promise<EndpointRecord> {
  // Enabling clears the reason it was disabled; disabling by hand records that.
  const { rows } = await tx.query<EndpointRow>(
    `UPDATE webhook_endpoints
        SET url = coalesce($3, url),
            event_types = coalesce($4, event_types),
            status = coalesce($5::endpoint_status, status),
            disabled_reason = CASE $5::endpoint_status
                                WHEN 'enabled' THEN NULL
                                WHEN 'disabled' THEN coalesce(disabled_reason, 'disabled by an admin')
                                ELSE disabled_reason END
      WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL
      RETURNING ${ENDPOINT_COLUMNS}`,
    [tenantId, id, change.url ?? null, change.eventTypes ?? null, change.status ?? null],
  );
  return endpoint(rows[0] as EndpointRow);
}

/** Pending and retrying deliveries stop at their next attempt (`endpoint_disabled`). */
export async function deleteEndpoint(tx: Tx, tenantId: string, id: string): Promise<void> {
  await tx.query(
    `UPDATE webhook_endpoints
        SET deleted_at = now(), status = 'disabled', disabled_reason = 'deleted'
      WHERE tenant_id = $1 AND id = $2`,
    [tenantId, id],
  );
}

/** Stores a sealed secret; the caller seals with the endpoint id as context, so it comes first. */
export async function insertEndpointSecret(
  tx: Tx,
  tenantId: string,
  endpointId: string,
  sealed: Buffer,
): Promise<void> {
  await tx.query(
    `INSERT INTO webhook_endpoint_secrets (tenant_id, endpoint_id, secret_enc) VALUES ($1, $2, $3)`,
    [tenantId, endpointId, sealed],
  );
}

/** ADR-008 rotation: the current secrets stay valid for `overlapHours` more. */
export async function expireEndpointSecrets(
  tx: Tx,
  tenantId: string,
  endpointId: string,
  at: Date,
): Promise<void> {
  await tx.query(
    `UPDATE webhook_endpoint_secrets SET expires_at = $3
      WHERE tenant_id = $1 AND endpoint_id = $2 AND (expires_at IS NULL OR expires_at > $3)`,
    [tenantId, endpointId, at],
  );
}

/** The sealed secrets that sign at `now`, newest first. */
export async function validEndpointSecrets(
  tx: Tx,
  tenantId: string,
  endpointId: string,
  now: Date,
): Promise<Buffer[]> {
  const { rows } = await tx.query<{ secret_enc: Buffer }>(
    `SELECT secret_enc FROM webhook_endpoint_secrets
      WHERE tenant_id = $1 AND endpoint_id = $2 AND (expires_at IS NULL OR expires_at > $3)
      ORDER BY id DESC`,
    [tenantId, endpointId, now],
  );
  return rows.map((row) => row.secret_enc);
}

export interface EmitOptions {
  /** Only this endpoint, whatever it subscribes to (the `ping` of POST …/test). */
  endpointId?: string;
}

/**
 * LLD 5 §B.1: one message per business event, one delivery per enabled endpoint subscribed to
 * its type, one deliver_webhook job per delivery, all in the caller's transaction, so a rollback
 * sends nothing and a commit guarantees an attempt (FR-WHK-07). `payload` is the JSON text of
 * `{type, timestamp, data}`; jsonb keeps its integers exact. Returns the delivery ids.
 */
export async function emitWebhook(
  tx: Tx,
  tenantId: string,
  type: string,
  payload: string,
  options: EmitOptions = {},
): Promise<{ messageId: string; deliveryIds: string[] }> {
  const { rows } = await tx.query<{ message_id: string; delivery_id: string | null }>(
    `WITH message AS (
       INSERT INTO webhook_messages (tenant_id, type, payload) VALUES ($1, $2, $3::jsonb)
       RETURNING id
     ), deliveries AS (
       INSERT INTO webhook_deliveries (tenant_id, message_id, endpoint_id, next_attempt_at)
       SELECT $1, message.id, e.id, now()
         FROM message, webhook_endpoints e
        WHERE e.tenant_id = $1 AND e.status = 'enabled' AND e.deleted_at IS NULL
          AND CASE WHEN $4::uuid IS NULL THEN $2 = ANY (e.event_types) ELSE e.id = $4 END
       RETURNING id, message_id
     )
     SELECT message.id AS message_id, deliveries.id AS delivery_id
       FROM message LEFT JOIN deliveries ON deliveries.message_id = message.id`,
    [tenantId, type, payload, options.endpointId ?? null],
  );
  const deliveryIds = rows.flatMap((row) => (row.delivery_id === null ? [] : [row.delivery_id]));
  for (const deliveryId of deliveryIds) {
    await enqueueDelivery(tx, tenantId, deliveryId, null);
  }
  return { messageId: (rows[0] as { message_id: string }).message_id, deliveryIds };
}

/**
 * Queues (or moves) the one job of a delivery: the key `wh:{delivery}` replaces a queued run, so a
 * delivery never has two attempts waiting. Deliveries share no queue: they run in parallel, and
 * Standard Webhooks promises no order.
 */
export async function enqueueDelivery(
  tx: Tx,
  tenantId: string,
  deliveryId: string,
  runAt: Date | null,
): Promise<void> {
  await enqueueJob(tx, {
    task: 'deliver_webhook',
    payload: { tenantId, deliveryId },
    jobKey: `wh:${deliveryId}`,
    ...(runAt === null ? {} : { runAt }),
  });
}

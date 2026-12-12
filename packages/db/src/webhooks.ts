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

export type DeliveryStatus =
  'pending' | 'retrying' | 'delivered' | 'dead_lettered' | 'endpoint_disabled';

/** What the deliver_webhook job needs, read and locked in one statement. */
export interface DeliveryWork {
  id: string;
  status: DeliveryStatus;
  attemptCount: number;
  messageId: string;
  type: string;
  /** PostgreSQL's text of the jsonb payload: the body, identical on every attempt. */
  body: string;
  endpointId: string;
  endpointUrl: string;
  endpointLive: boolean;
}

export async function loadDeliveryWork(
  tx: Tx,
  tenantId: string,
  deliveryId: string,
): Promise<DeliveryWork | null> {
  const { rows } = await tx.query<{
    id: string;
    status: DeliveryStatus;
    attempt_count: number;
    message_id: string;
    type: string;
    body: string;
    endpoint_id: string;
    url: string;
    live: boolean;
  }>(
    `SELECT d.id, d.status, d.attempt_count, d.message_id, m.type, m.payload::text AS body,
            e.id AS endpoint_id, e.url, (e.status = 'enabled' AND e.deleted_at IS NULL) AS live
       FROM webhook_deliveries d
       JOIN webhook_messages m ON m.id = d.message_id
       JOIN webhook_endpoints e ON e.id = d.endpoint_id
      WHERE d.tenant_id = $1 AND d.id = $2
      FOR UPDATE OF d`,
    [tenantId, deliveryId],
  );
  const row = rows[0];
  if (row === undefined) return null;
  return {
    id: row.id,
    status: row.status,
    attemptCount: row.attempt_count,
    messageId: row.message_id,
    type: row.type,
    body: row.body,
    endpointId: row.endpoint_id,
    endpointUrl: row.url,
    endpointLive: row.live,
  };
}

export interface AttemptRecord {
  deliveryId: string;
  attemptedAt: Date;
  durationMs: number;
  statusCode: number | null;
  error: string | null;
  responseSnippet: string;
}

export async function recordDeliveryAttempt(
  tx: Tx,
  tenantId: string,
  attempt: AttemptRecord,
): Promise<void> {
  await tx.query(
    `INSERT INTO webhook_attempts
       (tenant_id, delivery_id, attempted_at, duration_ms, status_code, error, response_snippet)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      tenantId,
      attempt.deliveryId,
      attempt.attemptedAt,
      attempt.durationMs,
      attempt.statusCode,
      attempt.error,
      // text cannot hold NUL; varchar(1024) counts characters.
      attempt.responseSnippet.replaceAll('\u0000', '').slice(0, 1024),
    ],
  );
}

export async function setDeliveryState(
  tx: Tx,
  tenantId: string,
  deliveryId: string,
  state: {
    status: DeliveryStatus;
    attemptCount?: number;
    nextAttemptAt: Date | null;
    lastStatusCode?: number | null;
  },
): Promise<void> {
  await tx.query(
    `UPDATE webhook_deliveries
        SET status = $3::delivery_status,
            attempt_count = coalesce($4, attempt_count),
            next_attempt_at = $5,
            last_status_code = CASE WHEN $6::boolean THEN $7 ELSE last_status_code END
      WHERE tenant_id = $1 AND id = $2`,
    [
      tenantId,
      deliveryId,
      state.status,
      state.attemptCount ?? null,
      state.nextAttemptAt,
      state.lastStatusCode !== undefined,
      state.lastStatusCode ?? null,
    ],
  );
}

/** FR-WHK-04: a 410 disables the endpoint; the reason is shown in the dashboard. */
export async function disableEndpoint(
  tx: Tx,
  tenantId: string,
  endpointId: string,
  reason: string,
): Promise<void> {
  await tx.query(
    `UPDATE webhook_endpoints SET status = 'disabled', disabled_reason = $3
      WHERE tenant_id = $1 AND id = $2 AND status = 'enabled'`,
    [tenantId, endpointId, reason],
  );
}

export interface DeliveryAttemptView {
  attemptedAt: Date;
  durationMs: number | null;
  statusCode: number | null;
  error: string | null;
  responseSnippet: string | null;
}

export interface DeliveryRecord {
  id: string;
  messageId: string;
  type: string;
  /** The request body as sent. */
  body: string;
  endpointId: string;
  endpointUrl: string;
  status: DeliveryStatus;
  attemptCount: number;
  nextAttemptAt: Date | null;
  lastStatusCode: number | null;
  createdAt: Date;
  attempts: DeliveryAttemptView[];
}

interface DeliveryRow {
  id: string;
  message_id: string;
  type: string;
  body: string;
  endpoint_id: string;
  url: string;
  status: DeliveryStatus;
  attempt_count: number;
  next_attempt_at: Date | null;
  last_status_code: number | null;
  created_at: Date;
  attempts: {
    attempted_at: string;
    duration_ms: number | null;
    status_code: number | null;
    error: string | null;
    response_snippet: string | null;
  }[];
}

const DELIVERY_SELECT = `
  SELECT d.id, d.message_id, m.type, m.payload::text AS body, d.endpoint_id, e.url, d.status,
         d.attempt_count, d.next_attempt_at, d.last_status_code, m.created_at,
         coalesce((SELECT json_agg(json_build_object(
                     'attempted_at', a.attempted_at, 'duration_ms', a.duration_ms,
                     'status_code', a.status_code, 'error', a.error,
                     'response_snippet', a.response_snippet) ORDER BY a.attempted_at, a.id)
                   FROM webhook_attempts a WHERE a.delivery_id = d.id), '[]') AS attempts
    FROM webhook_deliveries d
    JOIN webhook_messages m ON m.id = d.message_id
    JOIN webhook_endpoints e ON e.id = d.endpoint_id`;

const delivery = (row: DeliveryRow): DeliveryRecord => ({
  id: row.id,
  messageId: row.message_id,
  type: row.type,
  body: row.body,
  endpointId: row.endpoint_id,
  endpointUrl: row.url,
  status: row.status,
  attemptCount: row.attempt_count,
  nextAttemptAt: row.next_attempt_at,
  lastStatusCode: row.last_status_code,
  createdAt: row.created_at,
  attempts: row.attempts.map((a) => ({
    attemptedAt: new Date(a.attempted_at),
    durationMs: a.duration_ms,
    statusCode: a.status_code,
    error: a.error,
    responseSnippet: a.response_snippet,
  })),
});

/** FR-WHK-06: the delivery log, newest first, with every attempt. */
export async function listDeliveries(
  tx: Tx,
  tenantId: string,
  filter: { status: DeliveryStatus | null; endpointId: string | null },
  page: { after: string | null; limit: number },
): Promise<{ deliveries: DeliveryRecord[]; hasMore: boolean }> {
  const { rows } = await tx.query<DeliveryRow>(
    `${DELIVERY_SELECT}
     WHERE d.tenant_id = $1
       AND ($2::delivery_status IS NULL OR d.status = $2)
       AND ($3::uuid IS NULL OR d.endpoint_id = $3)
       AND ($4::uuid IS NULL OR d.id < $4)
     ORDER BY d.id DESC LIMIT $5`,
    [tenantId, filter.status, filter.endpointId, page.after, page.limit + 1],
  );
  return {
    deliveries: rows.slice(0, page.limit).map(delivery),
    hasMore: rows.length > page.limit,
  };
}

export async function getDelivery(
  tx: Tx,
  tenantId: string,
  id: string,
  options: { forUpdate?: boolean } = {},
): Promise<DeliveryRecord | null> {
  const { rows } = await tx.query<DeliveryRow>(
    `${DELIVERY_SELECT} WHERE d.tenant_id = $1 AND d.id = $2
     ${options.forUpdate === true ? 'FOR UPDATE OF d' : ''}`,
    [tenantId, id],
  );
  return rows[0] === undefined ? null : delivery(rows[0]);
}

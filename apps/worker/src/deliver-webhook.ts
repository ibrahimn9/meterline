/**
 * deliver_webhook (LLD 5 §B.4, ADR-008): one signed attempt through the egress proxy, then the
 * delivery's next state. The HTTP call runs outside any transaction, so a slow receiver holds no
 * lock or connection for its 15 s.
 */
import {
  disableEndpoint,
  enqueueDelivery,
  loadDeliveryWork,
  recordDeliveryAttempt,
  setDeliveryState,
  validEndpointSecrets,
} from '@meterline/db';
import type { Db, DeliveryWork, Tx } from '@meterline/db';
import type { Clock } from '@meterline/domain';
import type { Logger } from '@meterline/observability';
import {
  nextAttemptDelayMs,
  parseRetryAfter,
  secretContext,
  webhookHeaders,
} from '@meterline/webhooks';
import type { DeliveryResult, SecretBox, WebhookClient } from '@meterline/webhooks';
import { z } from 'zod';

export const deliverPayloadSchema = z.object({ tenantId: z.uuid(), deliveryId: z.uuid() });
export type DeliverPayload = z.infer<typeof deliverPayloadSchema>;

export interface WebhookDeps {
  db: Db;
  clock: Clock;
  logger: Logger;
  webhookClient: WebhookClient;
  secretBox: SecretBox;
  /** In [0, 1): the schedule's jitter. */
  random: () => number;
}

export type DeliverOutcome =
  | { kind: 'skipped'; reason: 'unknown' | 'finished' }
  | { kind: 'endpoint_disabled' }
  | { kind: 'delivered'; statusCode: number }
  | { kind: 'retrying'; attempts: number; runAt: Date }
  | { kind: 'dead_lettered'; attempts: number }
  | { kind: 'gone' };

const FINISHED = new Set(['delivered', 'dead_lettered', 'endpoint_disabled']);

interface Prepared {
  work: DeliveryWork;
  secrets: string[];
}

export async function deliverWebhook(
  deps: WebhookDeps,
  payload: DeliverPayload,
): Promise<DeliverOutcome> {
  const { tenantId, deliveryId } = payload;
  const prepared = await deps.db.withTenantTx(
    tenantId,
    async (tx): Promise<Prepared | DeliverOutcome> => {
      const work = await loadDeliveryWork(tx, tenantId, deliveryId);
      if (work === null) return { kind: 'skipped', reason: 'unknown' };
      if (FINISHED.has(work.status)) return { kind: 'skipped', reason: 'finished' };
      if (!work.endpointLive) {
        await setDeliveryState(tx, tenantId, deliveryId, {
          status: 'endpoint_disabled',
          nextAttemptAt: null,
        });
        return { kind: 'endpoint_disabled' };
      }
      const sealed = await validEndpointSecrets(
        tx,
        tenantId,
        work.endpointId,
        new Date(deps.clock.nowMs()),
      );
      const context = secretContext(tenantId, work.endpointId);
      return { work, secrets: sealed.map((s) => deps.secretBox.open(s, context)) };
    },
  );
  if ('kind' in prepared) return prepared;
  const { work, secrets } = prepared;

  const attemptedAt = new Date(deps.clock.nowMs());
  const headers = webhookHeaders(secrets, {
    msgId: `msg_${work.messageId}`,
    timestamp: Math.floor(attemptedAt.getTime() / 1000),
    body: work.body,
  });
  const result = await deps.webhookClient.post(work.endpointUrl, work.body, headers);
  return deps.db.withTenantTx(tenantId, (tx) =>
    settle(deps, tx, tenantId, work, attemptedAt, result),
  );
}

async function settle(
  deps: WebhookDeps,
  tx: Tx,
  tenantId: string,
  work: DeliveryWork,
  attemptedAt: Date,
  result: DeliveryResult,
): Promise<DeliverOutcome> {
  const statusCode = result.statusCode ?? null;
  await recordDeliveryAttempt(tx, tenantId, {
    deliveryId: work.id,
    attemptedAt,
    durationMs: result.durationMs,
    statusCode,
    error: result.error ?? null,
    responseSnippet: result.snippet,
  });
  const attempts = work.attemptCount + 1;
  // A 2xx counts even when the receiver's body was cut at 64 KB.
  const ok = statusCode !== null && statusCode >= 200 && statusCode < 300;
  if (ok) {
    await setDeliveryState(tx, tenantId, work.id, {
      status: 'delivered',
      attemptCount: attempts,
      nextAttemptAt: null,
      lastStatusCode: statusCode,
    });
    return { kind: 'delivered', statusCode };
  }
  if (statusCode === 410) {
    await disableEndpoint(tx, tenantId, work.endpointId, '410 Gone received');
    await setDeliveryState(tx, tenantId, work.id, {
      status: 'endpoint_disabled',
      attemptCount: attempts,
      nextAttemptAt: null,
      lastStatusCode: statusCode,
    });
    return { kind: 'gone' };
  }
  const now = deps.clock.nowMs();
  const delay = nextAttemptDelayMs(
    attempts,
    deps.random(),
    parseRetryAfter(result.retryAfter, now),
  );
  if (delay === null) {
    await setDeliveryState(tx, tenantId, work.id, {
      status: 'dead_lettered',
      attemptCount: attempts,
      nextAttemptAt: null,
      lastStatusCode: statusCode,
    });
    return { kind: 'dead_lettered', attempts };
  }
  const runAt = new Date(now + delay);
  await setDeliveryState(tx, tenantId, work.id, {
    status: 'retrying',
    attemptCount: attempts,
    nextAttemptAt: runAt,
    lastStatusCode: statusCode,
  });
  // Same key: graphile-worker detaches it from this running job and queues the next attempt.
  await enqueueDelivery(tx, tenantId, work.id, runAt);
  return { kind: 'retrying', attempts, runAt };
}

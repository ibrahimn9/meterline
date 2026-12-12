import { webhookBody } from '@meterline/contracts';
import type { WebhookEvent } from '@meterline/contracts';
import { emitWebhook } from '@meterline/db';
import type { Tx } from '@meterline/db';

/** LLD 5 §B.1: the event's message and deliveries, in the transaction of the change (ADR-022). */
export async function emitEvent(tx: Tx, tenantId: string, event: WebhookEvent): Promise<void> {
  await emitWebhook(tx, tenantId, event.type, webhookBody(event));
}

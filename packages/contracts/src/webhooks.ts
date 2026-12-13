/**
 * Outgoing webhook bodies (LLD 5 §B.2): thin objects, captured when the event happens and
 * written with the change that causes it (ADR-007, ADR-022). Cents are bigints (ADR-004) and
 * become exact JSON integers through `JSON.rawJSON`, so {@link webhookBody} is a plain
 * `JSON.stringify`.
 */
import './json.ts';

/** FR-WHK-02: the event types of v1, and v1.1's usage.threshold_reached (ADR-027). */
export const WEBHOOK_EVENT_TYPES = [
  'invoice.created',
  'invoice.finalized',
  'invoice.paid',
  'invoice.payment_failed',
  'invoice.voided',
  'credit_note.created',
  'subscription.started',
  'subscription.terminated',
  'usage.threshold_reached',
] as const;

export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

export interface WebhookEvent {
  /** A subscribable type, or `ping` (POST /v1/webhook-endpoints/{id}/test). */
  type: WebhookEventType | 'ping';
  timestamp: string;
  data: Record<string, unknown>;
}

export interface InvoiceEventSource {
  id: string;
  number: string | null;
  customerExternalId: string;
  status: string;
  totalCents: bigint;
  currency: string;
  periodStart: Date;
  periodEnd: Date;
}

export function invoiceEvent(
  type: Extract<WebhookEventType, `invoice.${string}`>,
  at: Date,
  invoice: InvoiceEventSource,
): WebhookEvent {
  return {
    type,
    timestamp: at.toISOString(),
    data: {
      id: invoice.id,
      object: 'invoice',
      number: invoice.number,
      customer_external_id: invoice.customerExternalId,
      status: invoice.status,
      total_cents: JSON.rawJSON(invoice.totalCents.toString()),
      currency: invoice.currency,
      period_start: invoice.periodStart.toISOString(),
      period_end: invoice.periodEnd.toISOString(),
    },
  };
}

export interface CreditNoteEventSource {
  id: string;
  number: string;
  invoiceId: string;
  invoiceNumber: string | null;
  customerExternalId: string;
  amountCents: bigint;
  currency: string;
  reason: string;
}

export function creditNoteEvent(at: Date, note: CreditNoteEventSource): WebhookEvent {
  return {
    type: 'credit_note.created',
    timestamp: at.toISOString(),
    data: {
      id: note.id,
      object: 'credit_note',
      number: note.number,
      invoice_id: note.invoiceId,
      invoice_number: note.invoiceNumber,
      customer_external_id: note.customerExternalId,
      amount_cents: JSON.rawJSON(note.amountCents.toString()),
      currency: note.currency,
      reason: note.reason,
    },
  };
}

export interface SubscriptionEventSource {
  id: string;
  customerExternalId: string;
  planCode: string;
  planVersion: number;
  status: string;
  startedAt: Date;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  terminatedAt: Date | null;
}

export function subscriptionEvent(
  type: Extract<WebhookEventType, `subscription.${string}`>,
  at: Date,
  sub: SubscriptionEventSource,
): WebhookEvent {
  return {
    type,
    timestamp: at.toISOString(),
    data: {
      id: sub.id,
      object: 'subscription',
      customer_external_id: sub.customerExternalId,
      plan_code: sub.planCode,
      plan_version: sub.planVersion,
      status: sub.status,
      started_at: sub.startedAt.toISOString(),
      current_period_start: sub.currentPeriodStart.toISOString(),
      current_period_end: sub.currentPeriodEnd.toISOString(),
      terminated_at: sub.terminatedAt?.toISOString() ?? null,
    },
  };
}

export interface ThresholdEventSource {
  thresholdId: string;
  customerId: string;
  customerExternalId: string;
  metricCode: string;
  kind: 'absolute' | 'percent';
  percent: string | null;
  /** The allowance the percentage applied to (explicit, or the plan's free units). */
  allowance: string | null;
  /** The quantity that counts as reached, and what was measured. Decimal strings. */
  trigger: string;
  quantity: string;
  subscriptionId: string;
  periodStart: Date;
  periodEnd: Date;
}

/** ADR-027: sent once per threshold and subscription period. */
export function thresholdReachedEvent(at: Date, source: ThresholdEventSource): WebhookEvent {
  return {
    type: 'usage.threshold_reached',
    timestamp: at.toISOString(),
    data: {
      id: source.thresholdId,
      object: 'usage_threshold',
      customer_id: source.customerId,
      customer_external_id: source.customerExternalId,
      metric_code: source.metricCode,
      kind: source.kind,
      percent: source.percent,
      allowance: source.allowance,
      threshold: source.trigger,
      quantity: source.quantity,
      subscription_id: source.subscriptionId,
      period_start: source.periodStart.toISOString(),
      period_end: source.periodEnd.toISOString(),
    },
  };
}

/** The test message of POST /v1/webhook-endpoints/{id}/test. */
export function pingEvent(at: Date, endpointId: string): WebhookEvent {
  return {
    type: 'ping',
    timestamp: at.toISOString(),
    data: { object: 'ping', endpoint_id: endpointId },
  };
}

/** The message body as stored and sent: `{type, timestamp, data}`. */
export function webhookBody(event: WebhookEvent): string {
  return JSON.stringify(event);
}

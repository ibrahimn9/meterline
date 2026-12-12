/**
 * Outgoing webhook bodies (LLD 5 §B.2): thin objects, captured when the event happens and
 * queued with the change that causes it (ADR-007). Cents are decimal strings in the queued
 * payload, which is plain JSON; the emitter (M5) writes them as exact integers.
 */

/** FR-WHK-02: the event types of v1. */
export const WEBHOOK_EVENT_TYPES = [
  'invoice.created',
  'invoice.finalized',
  'invoice.paid',
  'invoice.payment_failed',
  'invoice.voided',
  'credit_note.created',
  'subscription.started',
  'subscription.terminated',
] as const;

export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

export interface WebhookEvent {
  type: WebhookEventType;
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
      total_cents: invoice.totalCents.toString(),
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
      amount_cents: note.amountCents.toString(),
      currency: note.currency,
      reason: note.reason,
    },
  };
}

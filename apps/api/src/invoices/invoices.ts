/**
 * Invoices (LLD 6 §2 "Invoices and payments", FR-INV-02): list and read, lines on
 * `?expand=lines`. Amounts are integer cents and formatted strings (LLD 6 §1); quantities and
 * exact amounts are canonical decimal strings.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { Controller, Get, Inject, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import {
  createCreditNoteSchema,
  creditNoteEvent,
  invoiceEvent,
  markInvoicePaidSchema,
  voidInvoiceSchema,
} from '@meterline/contracts';
import {
  allocateCreditNoteNumber,
  cancelJob,
  reverseConsumption,
  createCreditNote,
  findCustomer,
  getCustomer,
  getInvoice,
  invoiceLines,
  invoiceSummary,
  listInvoices,
  loadBillingPlan,
  markInvoicePaid,
  paymentAttempts,
  recordAudit,
  recordManualPayment,
  tenantBillingSettings,
  tenantProfile,
  voidInvoice,
} from '@meterline/db';
import type {
  CreditNoteRecord,
  InvoiceLineRecord,
  InvoiceRecord,
  InvoiceStatus,
  PaymentAttempt,
  Tx,
} from '@meterline/db';
import { queryLineEvents } from '@meterline/clickhouse';
import { decimal, toDecimalString } from '@meterline/domain';

import { isoFromClickHouse } from '../events/event-lookup.ts';
import { parseBody, readJsonBody } from '../http/body.ts';
import { principalOf, requestIdOf } from '../http/context.ts';
import { AdminGuard, WIRED } from '../http/guard.ts';
import { stringifyExact } from '../http/json.ts';
import { euros } from '../http/money.ts';
import { encodeCursor, pageOf } from '../http/page.ts';
import { ApiProblem } from '../http/problem.ts';
import { runWrite, sendJson } from '../http/write.ts';
import { instantOf, parseCustomerRef } from '../usage/usage.ts';
import { emitEvent } from '../webhooks/emit.ts';
import type { WiredApi } from '../wire.ts';
import { invoicePdf } from './invoice-pdf.ts';
import { verifyInvoice } from './verification.ts';
import type { VerificationReport } from './verification.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES: readonly InvoiceStatus[] = [
  'draft',
  'finalized',
  'payment_failed',
  'paid',
  'voided',
];
const EXPANSIONS = new Set(['lines', 'customer']);
const SUMMARY_MAX_MS = 366 * 86_400_000;

/** numeric(38,12) as PostgreSQL prints it → canonical ("120.000000000000" → "120"). */
function plain(value: string): string {
  return toDecimalString(decimal(value));
}

function plainOrNull(value: string | null): string | null {
  return value === null ? null : plain(value);
}

export function renderInvoice(invoice: InvoiceRecord) {
  return {
    id: invoice.id,
    number: invoice.number,
    status: invoice.status,
    customer: {
      id: invoice.customerId,
      external_id: invoice.customerExternalId,
      name: invoice.customerName,
    },
    subscription_id: invoice.subscriptionId,
    period_start: invoice.periodStart.toISOString(),
    period_end: invoice.periodEnd.toISOString(),
    currency: invoice.currency,
    subtotal_cents: invoice.subtotalCents,
    subtotal: euros(invoice.subtotalCents),
    total_cents: invoice.totalCents,
    total: euros(invoice.totalCents),
    credited_cents: invoice.creditedCents,
    credited: euros(invoice.creditedCents),
    finalized_at: invoice.finalizedAt?.toISOString() ?? null,
    paid_at: invoice.paidAt?.toISOString() ?? null,
    voided_at: invoice.voidedAt?.toISOString() ?? null,
    void_reason: invoice.voidReason,
    created_at: invoice.createdAt.toISOString(),
  };
}

export function renderLine(line: InvoiceLineRecord) {
  return {
    id: line.id,
    position: line.position,
    kind: line.kind,
    description: line.description,
    charge_id: line.chargeId,
    metric_version: line.metricVersion,
    quantity: plainOrNull(line.quantity),
    free_units: plainOrNull(line.freeUnits),
    billable_quantity: plainOrNull(line.billableQuantity),
    breakdown: line.breakdown,
    amount_exact: plain(line.amountExact),
    amount_cents: line.amountCents,
    amount: euros(line.amountCents),
    adjusts_period_start: line.adjustsPeriodStart?.toISOString() ?? null,
    adjusts_invoice_id: line.adjustsInvoiceId,
  };
}

export function renderCreditNote(note: CreditNoteRecord) {
  return {
    id: note.id,
    number: note.number,
    invoice_id: note.invoiceId,
    amount_cents: note.amountCents,
    amount: euros(note.amountCents),
    reason: note.reason,
    created_at: note.createdAt.toISOString(),
  };
}

/** Unpaid and finalized: the states a void or a manual payment applies to (LLD 4 §9). */
const UNPAID: readonly InvoiceStatus[] = ['finalized', 'payment_failed'];
const CREDITABLE: readonly InvoiceStatus[] = ['finalized', 'payment_failed', 'paid'];

function eventSource(invoice: InvoiceRecord, status: InvoiceStatus) {
  return {
    id: invoice.id,
    number: invoice.number,
    customerExternalId: invoice.customerExternalId,
    status,
    totalCents: invoice.totalCents,
    currency: invoice.currency,
    periodStart: invoice.periodStart,
    periodEnd: invoice.periodEnd,
  };
}

export function renderVerification(report: VerificationReport, checkedAt: Date) {
  return {
    invoice_id: report.invoiceId,
    matches: report.matches,
    checked_at: checkedAt.toISOString(),
    subtotal_cents: report.subtotalCents,
    total_cents: report.totalCents,
    lines: report.lines.map((line) => ({
      line_id: line.lineId,
      position: line.position,
      kind: line.kind,
      status: line.status,
      stored_amount_cents: line.storedAmountCents,
      expected_amount_cents: line.expectedAmountCents,
      billed_quantity: line.billedQuantity === null ? null : toDecimalString(line.billedQuantity),
      current_quantity:
        line.currentQuantity === null ? null : toDecimalString(line.currentQuantity),
      explained_by: line.explainedBy,
      detail: line.detail,
    })),
  };
}

/** Line events page cursor: the last event's sort key (timestamp ms, transaction id). */
function eventCursor(after: string | null): { timestampMs: number; transactionId: string } | null {
  if (after === null) return null;
  const match = /^([0-9]{1,15})\|(.+)$/s.exec(after);
  if (match === null)
    throw new ApiProblem('invalid_request', 'cursor is not one this API returned');
  return { timestampMs: Number(match[1]), transactionId: match[2] ?? '' };
}

function renderPaymentAttempt(attempt: PaymentAttempt) {
  return {
    id: attempt.id,
    object: 'payment_attempt',
    invoice_id: attempt.invoiceId,
    attempt: attempt.attemptNo,
    status: attempt.status,
    failure_code: attempt.failureCode,
    stripe_payment_intent_id: attempt.stripePaymentIntentId,
    manual: attempt.manual,
    note: attempt.note,
    created_at: attempt.createdAt.toISOString(),
    updated_at: attempt.updatedAt.toISOString(),
  };
}

export function invoiceNotFound(id: string): ApiProblem {
  return new ApiProblem('not_found', `no invoice ${JSON.stringify(id)}`);
}

@Controller('v1/invoices')
@UseGuards(AdminGuard)
export class InvoicesController {
  private readonly wired: WiredApi;
  constructor(@Inject(WIRED) wired: WiredApi) {
    this.wired = wired;
  }

  /** `?status=&customer=&from=&to=`: from/to bound the period start, half-open. */
  @Get()
  async list(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const { tenantId } = principalOf(req);
    const page = pageOf(req);
    if (page.after !== null && !UUID.test(page.after)) {
      throw new ApiProblem('invalid_request', 'cursor is not one this API returned');
    }
    const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
    const statusText = query.get('status');
    const status = STATUSES.find((s) => s === statusText) ?? null;
    if (statusText !== null && status === null) {
      throw new ApiProblem('invalid_request', `status must be one of ${STATUSES.join(', ')}`);
    }
    const customerText = query.get('customer');
    const ref = customerText === null ? null : parseCustomerRef(customerText);
    if (customerText !== null && ref === null) {
      throw new ApiProblem(
        'invalid_request',
        'customer must be a customer id or ext:{external_id}',
      );
    }
    const fromText = query.get('from');
    const toText = query.get('to');
    const from = fromText === null ? null : new Date(instantOf('from', fromText));
    const to = toText === null ? null : new Date(instantOf('to', toText));

    const result = await this.wired.db.withTenantTx(tenantId, async (tx) => {
      const customer = ref === null ? null : await findCustomer(tx, tenantId, ref);
      // A customer this tenant does not have has no invoices.
      if (ref !== null && customer === null) return { invoices: [], hasMore: false };
      return listInvoices(
        tx,
        tenantId,
        { status, customerId: customer?.id ?? null, from, to },
        page,
      );
    });
    const last = result.invoices.at(-1);
    sendJson(res, {
      status: 200,
      body: stringifyExact({
        data: result.invoices.map(renderInvoice),
        next_cursor: result.hasMore && last !== undefined ? encodeCursor(last.id) : null,
      }),
    });
  }

  /** FR-INV-02: `?expand=lines` adds the lines, in position order. */
  /**
   * The overview's money figures (S1, design addition): issued invoices in [from, to), default
   * the current UTC month so far, against the window of the same length before. Declared before
   * `:id` so the router does not read "summary" as an invoice id.
   */
  @Get('summary')
  async summary(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const { tenantId } = principalOf(req);
    const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
    const nowMs = this.wired.clock.nowMs();
    const now = new Date(nowMs);
    const fromText = query.get('from');
    const toText = query.get('to');
    const fromMs =
      fromText === null
        ? Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)
        : instantOf('from', fromText);
    const toMs = toText === null ? nowMs + 1 : instantOf('to', toText);
    if (toMs <= fromMs) throw new ApiProblem('invalid_request', 'to must be after from');
    if (toMs - fromMs > SUMMARY_MAX_MS) {
      throw new ApiProblem('invalid_request', 'the window may span at most 366 days');
    }
    const summary = await this.wired.db.withTenantTx(tenantId, (tx) =>
      invoiceSummary(tx, tenantId, new Date(fromMs), new Date(toMs)),
    );
    const totals = (t: { invoiceCount: number; billedCents: bigint }) => ({
      invoice_count: t.invoiceCount,
      billed_cents: t.billedCents,
      billed: euros(t.billedCents),
    });
    const body = {
      object: 'invoice_summary',
      from: new Date(fromMs).toISOString(),
      to: new Date(toMs).toISOString(),
      ...totals(summary.current),
      previous: {
        from: new Date(fromMs - (toMs - fromMs)).toISOString(),
        to: new Date(fromMs).toISOString(),
        ...totals(summary.previous),
      },
      by_plan: summary.byPlan.map((p) => ({
        plan: { code: p.planCode, name: p.planName },
        ...totals(p),
      })),
      payment_failed: {
        invoice_count: summary.failed.invoiceCount,
        at_risk_cents: summary.failed.atRiskCents,
        at_risk: euros(summary.failed.atRiskCents),
      },
    };
    sendJson(res, { status: 200, body: stringifyExact(body) });
  }

  @Get(':id')
  async read(
    @Param('id') id: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
    const expand = (query.get('expand') ?? '').split(',').filter((part) => part !== '');
    const unknown = expand.find((part) => !EXPANSIONS.has(part));
    if (unknown !== undefined) {
      throw new ApiProblem('invalid_request', `expand accepts lines and customer, not ${unknown}`);
    }
    const found = UUID.test(id)
      ? await this.wired.db.withTenantTx(tenantId, async (tx) => {
          const invoice = await getInvoice(tx, tenantId, id);
          if (invoice === null) return null;
          const lines = expand.includes('lines')
            ? await invoiceLines(tx, tenantId, invoice.id)
            : null;
          return { invoice, lines };
        })
      : null;
    if (found === null) throw invoiceNotFound(id);
    const body = {
      ...renderInvoice(found.invoice),
      ...(found.lines === null ? {} : { lines: found.lines.map(renderLine) }),
    };
    sendJson(res, { status: 200, body: stringifyExact(body) });
  }

  /** The invoice, locked for the rest of the transaction; a 404 when the tenant has none. */
  private async locked(tx: Tx, tenantId: string, id: string): Promise<InvoiceRecord> {
    const invoice = UUID.test(id) ? await getInvoice(tx, tenantId, id, { forUpdate: true }) : null;
    if (invoice === null) throw invoiceNotFound(id);
    return invoice;
  }

  private audit(
    req: IncomingMessage,
    tx: Tx,
    action: string,
    target: { type: string; id: string },
    before: unknown,
    after: unknown,
  ) {
    const { tenantId, actorType, actorId } = principalOf(req);
    return recordAudit(tx, tenantId, {
      actorType,
      actorId,
      action,
      targetType: target.type,
      targetId: target.id,
      before,
      after,
      requestId: requestIdOf(req),
    });
  }

  /**
   * FR-INV-09, BR-56: an unpaid finalized invoice becomes voided and keeps its number; its
   * pending charge is cancelled and invoice.voided is queued (LLD 4 §9).
   */
  @Post(':id/void')
  async void(
    @Param('id') id: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const body = await readJsonBody(req);
    const { reason } = parseBody(voidInvoiceSchema, body.value);
    const response = await runWrite(this.wired.db, req, tenantId, body.bytes, async (tx) => {
      const before = await this.locked(tx, tenantId, id);
      if (!UNPAID.includes(before.status)) {
        throw new ApiProblem(
          'invoice_not_voidable',
          `the invoice is ${before.status}; only finalized or payment_failed invoices can be voided`,
        );
      }
      const at = new Date(this.wired.clock.nowMs());
      await voidInvoice(tx, tenantId, before.id, { reason, at });
      await cancelJob(tx, `charge:${before.id}`);
      // ADR-028: credits the close applied go back to their lots, original expiry kept.
      const returned = await reverseConsumption(tx, tenantId, before.id, at);
      const event = invoiceEvent('invoice.voided', at, eventSource(before, 'voided'));
      await emitEvent(tx, tenantId, event);
      await this.audit(
        req,
        tx,
        'invoice.voided',
        { type: 'invoice', id: before.id },
        { status: before.status },
        {
          status: 'voided',
          reason,
          ...(returned > 0n ? { wallet_credit_returned_cents: returned.toString() } : {}),
        },
      );
      const after = await getInvoice(tx, tenantId, before.id);
      if (after === null) throw invoiceNotFound(id);
      return { status: 200, body: stringifyExact(renderInvoice(after)) };
    });
    sendJson(res, response);
  }

  /** FR-PAY-05: paid outside Stripe; the pending charge is cancelled and invoice.paid queued. */
  @Post(':id/mark-paid')
  async markPaid(
    @Param('id') id: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const body = await readJsonBody(req);
    const { note } = parseBody(markInvoicePaidSchema, body.value);
    const response = await runWrite(this.wired.db, req, tenantId, body.bytes, async (tx) => {
      const before = await this.locked(tx, tenantId, id);
      if (!UNPAID.includes(before.status)) {
        throw new ApiProblem(
          'invoice_not_payable',
          `the invoice is ${before.status}; only finalized or payment_failed invoices can be marked paid`,
        );
      }
      const at = new Date(this.wired.clock.nowMs());
      await markInvoicePaid(tx, tenantId, before.id, at);
      await recordManualPayment(tx, tenantId, before.id, note);
      await cancelJob(tx, `charge:${before.id}`);
      const event = invoiceEvent('invoice.paid', at, eventSource(before, 'paid'));
      await emitEvent(tx, tenantId, event);
      await this.audit(
        req,
        tx,
        'invoice.marked_paid',
        { type: 'invoice', id: before.id },
        { status: before.status },
        { status: 'paid', note },
      );
      const after = await getInvoice(tx, tenantId, before.id);
      if (after === null) throw invoiceNotFound(id);
      return { status: 200, body: stringifyExact(renderInvoice(after)) };
    });
    sendJson(res, response);
  }

  /**
   * FR-INV-08, BR-55: a credit note of at most the total minus earlier credit notes, numbered
   * <PREFIX>-CN-<YYYY>-<NNNNNN>. A paid invoice gets no Stripe refund in v1 (LLD 4 §9).
   */
  @Post(':id/credit-notes')
  async creditNote(
    @Param('id') id: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const body = await readJsonBody(req);
    const input = parseBody(createCreditNoteSchema, body.value);
    const response = await runWrite(this.wired.db, req, tenantId, body.bytes, async (tx) => {
      const invoice = await this.locked(tx, tenantId, id);
      if (!CREDITABLE.includes(invoice.status)) {
        throw new ApiProblem(
          'invoice_not_creditable',
          `the invoice is ${invoice.status}; credit notes need a finalized, payment_failed or paid invoice`,
        );
      }
      const remaining = invoice.totalCents - invoice.creditedCents;
      if (input.amountCents > remaining) {
        throw new ApiProblem(
          'credit_exceeds_invoice',
          `at most ${remaining.toString()} cents can still be credited on this invoice`,
          [{ pointer: '/amount_cents', message: 'exceeds the total minus earlier credit notes' }],
        );
      }
      const settings = await tenantBillingSettings(tx, tenantId);
      if (settings === null) throw invoiceNotFound(id);
      const at = new Date(this.wired.clock.nowMs());
      const number = await allocateCreditNoteNumber(tx, {
        tenantId,
        prefix: settings.prefix,
        year: at.getUTCFullYear(),
      });
      const note = await createCreditNote(tx, tenantId, {
        invoiceId: invoice.id,
        number,
        amountCents: input.amountCents,
        reason: input.reason,
      });
      const event = creditNoteEvent(at, {
        id: note.id,
        number,
        invoiceId: invoice.id,
        invoiceNumber: invoice.number,
        customerExternalId: invoice.customerExternalId,
        amountCents: note.amountCents,
        currency: invoice.currency,
        reason: note.reason,
      });
      await emitEvent(tx, tenantId, event);
      await this.audit(
        req,
        tx,
        'credit_note.created',
        { type: 'invoice', id: invoice.id },
        { credited_cents: invoice.creditedCents.toString() },
        {
          credited_cents: (invoice.creditedCents + note.amountCents).toString(),
          credit_note: number,
          reason: note.reason,
        },
      );
      return { status: 201, body: stringifyExact(renderCreditNote(note)) };
    });
    sendJson(res, response);
  }

  /** FR-INV-11, LLD 4 §8: the invoice recomputed from the plan and the raw events. */
  /** LLD 5 §A.2, FR-PAY-05: attempts in order, Stripe and manual. */
  @Get(':id/payments')
  async payments(
    @Param('id') id: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const attempts = UUID.test(id)
      ? await this.wired.db.withTenantTx(tenantId, async (tx) => {
          const invoice = await getInvoice(tx, tenantId, id);
          return invoice === null ? null : paymentAttempts(tx, tenantId, invoice.id);
        })
      : null;
    if (attempts === null) throw invoiceNotFound(id);
    sendJson(res, {
      status: 200,
      body: JSON.stringify({ data: attempts.map(renderPaymentAttempt), next_cursor: null }),
    });
  }

  /**
   * FR-INV-10: the invoice as a PDF, built on request from the stored figures, so it always shows
   * the current status (paid, void). A draft has no number yet and is refused.
   */
  @Get(':id/pdf')
  async pdf(
    @Param('id') id: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const found = UUID.test(id)
      ? await this.wired.db.withTenantTx(tenantId, async (tx) => {
          const invoice = await getInvoice(tx, tenantId, id);
          if (invoice === null) return null;
          const [lines, tenant, customer] = [
            await invoiceLines(tx, tenantId, invoice.id),
            await tenantProfile(tx, tenantId),
            await getCustomer(tx, tenantId, { id: invoice.customerId }),
          ];
          return { invoice, lines, tenant, customer };
        })
      : null;
    if (found === null) throw invoiceNotFound(id);
    const { invoice, lines, tenant, customer } = found;
    if (invoice.status === 'draft' || invoice.number === null) {
      throw new ApiProblem('invoice_not_finalized', 'a draft invoice has no PDF yet');
    }
    const body = invoicePdf({
      tenantName: tenant?.name ?? '',
      invoice,
      lines,
      customer: {
        name: customer?.name ?? null,
        email: customer?.email ?? null,
        address: customer?.billingAddress ?? null,
      },
    });
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Length': String(body.length),
      // The number is the tenant prefix ([A-Z0-9], LLD 1 §3.1), the year and digits (ADR-009):
      // safe inside a quoted filename.
      'Content-Disposition': `attachment; filename="${invoice.number}.pdf"`,
      'Cache-Control': 'private, no-store',
    });
    res.end(body);
  }

  @Get(':id/verification')
  async verification(
    @Param('id') id: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const report = UUID.test(id) ? await verifyInvoice(this.wired, tenantId, id) : null;
    if (report === null) throw invoiceNotFound(id);
    const checkedAt = new Date(this.wired.clock.nowMs());
    sendJson(res, { status: 200, body: stringifyExact(renderVerification(report, checkedAt)) });
  }

  /**
   * NFR-AUD-01: the events behind a usage or late-adjustment line, oldest first, paged. For an
   * adjustment they are the events of the period it corrects; `ingested_at` shows the late ones.
   */
  @Get(':id/lines/:lineId/events')
  async lineEvents(
    @Param('id') id: string,
    @Param('lineId') lineId: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const page = pageOf(req);
    const after = eventCursor(page.after);
    const found =
      UUID.test(id) && UUID.test(lineId)
        ? await this.wired.db.withTenantTx(tenantId, async (tx) => {
            const invoice = await getInvoice(tx, tenantId, id);
            if (invoice === null) return null;
            const line = (await invoiceLines(tx, tenantId, invoice.id)).find(
              (l) => l.id === lineId,
            );
            if (line === undefined || line.chargeId === null) return null;
            const billed =
              line.kind === 'adjustment' && line.adjustsInvoiceId !== null
                ? await getInvoice(tx, tenantId, line.adjustsInvoiceId)
                : invoice;
            if (billed === null) return null;
            const plan = await loadBillingPlan(tx, tenantId, billed.planVersionId);
            const charge = plan?.charges.find((c) => c.id === line.chargeId);
            if (charge === undefined) return null;
            return { invoice: billed, line, charge };
          })
        : null;
    if (found === null) {
      throw new ApiProblem('not_found', `no usage line ${JSON.stringify(lineId)} on this invoice`);
    }
    const { invoice, line, charge } = found;
    const result = await queryLineEvents(
      this.wired.clickhouse,
      {
        tenantId,
        customerId: invoice.customerId,
        metric: {
          code: charge.metricCode,
          aggregation: charge.aggregation,
          property: charge.property,
          filters: charge.filters,
        },
        fromMs: invoice.periodStart.getTime(),
        toMs: invoice.periodEnd.getTime(),
      },
      { limit: page.limit, after },
    );
    // Stored properties are spliced in unchanged, so their numbers never become floats (ADR-004).
    const data = result.events.map((event) => {
      const head = JSON.stringify({
        transaction_id: event.transactionId,
        timestamp: isoFromClickHouse(event.timestamp),
        ingested_at: isoFromClickHouse(event.ingestedAt),
        counted: event.usable,
      });
      return `${head.slice(0, -1)},"properties":${event.properties}}`;
    });
    const last = result.events.at(-1);
    const head = JSON.stringify({
      line_id: line.id,
      metric: { code: charge.metricCode, aggregation: charge.aggregation },
      period_start: invoice.periodStart.toISOString(),
      period_end: invoice.periodEnd.toISOString(),
      next_cursor:
        result.hasMore && last !== undefined
          ? encodeCursor(
              `${String(Date.parse(isoFromClickHouse(last.timestamp)))}|${last.transactionId}`,
            )
          : null,
    });
    sendJson(res, { status: 200, body: `${head.slice(0, -1)},"data":[${data.join(',')}]}` });
  }
}

/**
 * Invoices (LLD 6 §2 "Invoices and payments", FR-INV-02): list and read, lines on
 * `?expand=lines`. Amounts are integer cents and formatted strings (LLD 6 §1); quantities and
 * exact amounts are canonical decimal strings.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { Controller, Get, Inject, Param, Req, Res, UseGuards } from '@nestjs/common';
import { findCustomer, getInvoice, invoiceLines, listInvoices } from '@meterline/db';
import type { InvoiceLineRecord, InvoiceRecord, InvoiceStatus } from '@meterline/db';
import { decimal, fromMinorUnits, toDecimalString } from '@meterline/domain';
import type { Cents } from '@meterline/domain';

import { keyOf } from '../http/context.ts';
import { AdminKeyGuard, WIRED } from '../http/guard.ts';
import { stringifyExact } from '../http/json.ts';
import { encodeCursor, pageOf } from '../http/page.ts';
import { ApiProblem } from '../http/problem.ts';
import { sendJson } from '../http/write.ts';
import { instantOf, parseCustomerRef } from '../usage/usage.ts';
import type { WiredApi } from '../wire.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES: readonly InvoiceStatus[] = [
  'draft',
  'finalized',
  'payment_failed',
  'paid',
  'voided',
];
const EXPANSIONS = new Set(['lines', 'customer']);

/** "92.00": two decimals, as LLD 6 §1 formats money. */
export function euros(cents: Cents): string {
  return fromMinorUnits(cents, 'EUR').amount.toFixed(2);
}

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

export function invoiceNotFound(id: string): ApiProblem {
  return new ApiProblem('not_found', `no invoice ${JSON.stringify(id)}`);
}

@Controller('v1/invoices')
@UseGuards(AdminKeyGuard)
export class InvoicesController {
  private readonly wired: WiredApi;
  constructor(@Inject(WIRED) wired: WiredApi) {
    this.wired = wired;
  }

  /** `?status=&customer=&from=&to=`: from/to bound the period start, half-open. */
  @Get()
  async list(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const { tenantId } = keyOf(req);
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
  @Get(':id')
  async read(
    @Param('id') id: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = keyOf(req);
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
}

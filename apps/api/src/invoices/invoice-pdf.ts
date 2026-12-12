/**
 * The invoice as a PDF (FR-INV-10, LLD 6 §2): the same figures as GET /v1/invoices/{id}, laid out
 * on A4. Amounts are formatted from integer cents with bigint arithmetic and quantities from their
 * decimal strings: no value passes through a JavaScript number (ADR-004).
 */
import type { BillingAddress, InvoiceLineRecord, InvoiceRecord } from '@meterline/db';
import { decimal, toDecimalString } from '@meterline/domain';

import { PAGE_HEIGHT, PAGE_WIDTH, PdfPage, renderPdf } from './pdf.ts';

export interface InvoicePdfInput {
  tenantName: string;
  invoice: InvoiceRecord;
  lines: readonly InvoiceLineRecord[];
  /** Null name and contact when the customer's personal data was erased (FR-CUS-06). */
  customer: { name: string | null; email: string | null; address: BillingAddress | null };
}

const MARGIN = 56;
const RIGHT = PAGE_WIDTH - MARGIN;
const QUANTITY_RIGHT = 420;
const ROW = 16;
const BODY = 9.5;
/** Room the totals block and footer need below the last row. */
const TOTALS_SPACE = 110;
const FOOTER_Y = 40;
const DESCRIPTION_MAX = 64;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function formatDate(at: Date): string {
  return `${String(at.getUTCDate())} ${MONTHS[at.getUTCMonth()] ?? ''} ${String(at.getUTCFullYear())}`;
}

function group(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** "€1,234.56", "-€12.00"; another currency is written as its code. */
export function formatMoney(cents: bigint, currency: string): string {
  const negative = cents < 0n;
  const abs = negative ? -cents : cents;
  const units = group((abs / 100n).toString());
  const fraction = (abs % 100n).toString().padStart(2, '0');
  const symbol = currency === 'EUR' ? '€' : `${currency} `;
  return `${negative ? '-' : ''}${symbol}${units}.${fraction}`;
}

/** "1,234,567.5" from the stored numeric text, canonical first ("120.000000000000" → "120"). */
export function formatQuantity(value: string): string {
  const canonical = toDecimalString(decimal(value));
  const negative = canonical.startsWith('-');
  const [whole = '0', fraction] = (negative ? canonical.slice(1) : canonical).split('.');
  return `${negative ? '-' : ''}${group(whole)}${fraction === undefined ? '' : `.${fraction}`}`;
}

function shorten(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

const STATUS_LABEL: Readonly<Record<InvoiceRecord['status'], string>> = {
  draft: 'Draft',
  finalized: 'Open',
  payment_failed: 'Payment failed',
  paid: 'Paid',
  voided: 'Void',
};

function header(page: PdfPage, input: InvoicePdfInput): number {
  const { invoice } = input;
  let y = PAGE_HEIGHT - MARGIN - 8;
  page.text(MARGIN, y, shorten(input.tenantName, 48), 16, 'bold');
  page.text(RIGHT - 150, y, 'Invoice', 16, 'bold');
  y -= 24;
  const facts: [string, string][] = [
    ['Number', invoice.number ?? 'Draft'],
    ['Issued', invoice.finalizedAt === null ? '-' : formatDate(invoice.finalizedAt)],
    ['Period', `${formatDate(invoice.periodStart)} – ${formatDate(invoice.periodEnd)}`],
    ['Status', STATUS_LABEL[invoice.status]],
  ];
  if (invoice.paidAt !== null) facts.push(['Paid', formatDate(invoice.paidAt)]);
  if (invoice.voidedAt !== null) facts.push(['Voided', formatDate(invoice.voidedAt)]);
  let factY = y;
  for (const [label, value] of facts) {
    page.text(RIGHT - 150, factY, label, BODY, 'bold');
    page.text(RIGHT - 100, factY, value, BODY);
    factY -= 14;
  }

  const { customer } = input;
  page.text(MARGIN, y, 'Bill to', BODY, 'bold');
  const billTo = [
    customer.name ?? `Customer ${invoice.customerExternalId}`,
    customer.email,
    customer.address?.line1,
    customer.address?.line2,
    customer.address === null
      ? undefined
      : [customer.address.postal_code, customer.address.city].filter(Boolean).join(' '),
    customer.address === null
      ? undefined
      : [customer.address.state, customer.address.country].filter(Boolean).join(', '),
  ].filter((line): line is string => typeof line === 'string' && line !== '');
  let billY = y - 14;
  for (const line of billTo) {
    page.text(MARGIN, billY, shorten(line, 56), BODY);
    billY -= 13;
  }
  if (invoice.voidReason !== null) {
    billY -= 6;
    page.text(MARGIN, billY, shorten(`Void: ${invoice.voidReason}`, 90), BODY, 'bold');
    billY -= 13;
  }
  return Math.min(billY, factY) - 18;
}

/**
 * Helvetica-Bold widths of the two right-aligned headings, per 1000 em: Q 778 u 611 a 556 n 611
 * t 333 i 278 t 333 y 556, and A 722 m 889 o 611 u 611 n 611 t 333.
 */
const QUANTITY_UNITS = 4056;
const AMOUNT_UNITS = 3777;
const LABEL_X = QUANTITY_RIGHT - 42;

function tableHeader(page: PdfPage, y: number): number {
  page.text(MARGIN, y, 'Description', BODY, 'bold');
  page.text(QUANTITY_RIGHT - (QUANTITY_UNITS * BODY) / 1000, y, 'Quantity', BODY, 'bold');
  page.text(RIGHT - (AMOUNT_UNITS * BODY) / 1000, y, 'Amount', BODY, 'bold');
  page.rule(MARGIN, y - 6, RIGHT, y - 6, 0.75, 0.2);
  return y - ROW - 4;
}

function footer(page: PdfPage, index: number, count: number): void {
  page.rule(MARGIN, FOOTER_Y + 14, RIGHT, FOOTER_Y + 14);
  page.text(MARGIN, FOOTER_Y, 'Issued by Meterline in Stripe test mode: no real money moves.', 8);
  page.textRight(RIGHT, FOOTER_Y, `${String(index + 1)} / ${String(count)}`, 8);
}

export function invoicePdf(input: InvoicePdfInput): Buffer {
  const { invoice } = input;
  const pages = [new PdfPage()];
  let page = pages[0] as PdfPage;
  let y = tableHeader(page, header(page, input));

  for (const line of input.lines) {
    if (y < MARGIN + 40) {
      page = new PdfPage();
      pages.push(page);
      y = tableHeader(page, PAGE_HEIGHT - MARGIN - 8);
    }
    page.text(MARGIN, y, shorten(line.description, DESCRIPTION_MAX), BODY);
    const quantity = line.billableQuantity ?? line.quantity;
    if (quantity !== null) page.textRight(QUANTITY_RIGHT, y, formatQuantity(quantity), BODY);
    page.textRight(RIGHT, y, formatMoney(line.amountCents, invoice.currency), BODY);
    page.rule(MARGIN, y - 5, RIGHT, y - 5, 0.25, 0.85);
    y -= ROW;
  }

  if (y < TOTALS_SPACE) {
    page = new PdfPage();
    pages.push(page);
    y = PAGE_HEIGHT - MARGIN - 8;
  }
  y -= 8;
  const totals: [string, bigint][] = [['Subtotal', invoice.subtotalCents]];
  if (invoice.creditedCents > 0n) totals.push(['Credit notes', -invoice.creditedCents]);
  for (const [label, cents] of totals) {
    page.text(LABEL_X, y, label, BODY);
    page.textRight(RIGHT, y, formatMoney(cents, invoice.currency), BODY);
    y -= 14;
  }
  page.rule(LABEL_X, y + 8, RIGHT, y + 8, 0.75, 0.2);
  y -= 6;
  page.text(LABEL_X, y, 'Total', 11, 'bold');
  page.textRight(RIGHT, y, formatMoney(invoice.totalCents, invoice.currency), 11, 'bold');
  if (invoice.subtotalCents < 0n) {
    // BR-57 (ADR-017): the total stops at zero and the rest is credited on the next invoice.
    page.text(MARGIN, y - 22, 'The negative balance is carried to the next invoice.', BODY);
  }

  pages.forEach((p, i) => {
    footer(p, i, pages.length);
  });
  return renderPdf(pages, `Invoice ${invoice.number ?? invoice.id}`);
}

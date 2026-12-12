import { describe, expect, it } from 'vitest';

import type { InvoiceLineRecord, InvoiceRecord } from '@meterline/db';

import {
  formatDate,
  formatMoney,
  formatQuantity,
  invoicePdf,
} from '../src/invoices/invoice-pdf.ts';
import { numericWidth, PdfPage, renderPdf, winAnsi } from '../src/invoices/pdf.ts';

/** Checks the cross-reference table: every entry points at its "n 0 obj" (PDF 1.4 §3.4.3). */
function checkStructure(pdf: Buffer): { objects: number; text: string } {
  const text = pdf.toString('latin1');
  expect(text.startsWith('%PDF-1.4\n')).toBe(true);
  expect(text.endsWith('%%EOF\n')).toBe(true);
  const startxref = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(text)?.[1]);
  expect(text.slice(startxref, startxref + 5)).toBe('xref\n');
  const header = /^xref\n0 (\d+)\n/.exec(text.slice(startxref));
  const size = Number(header?.[1]);
  const entries = text
    .slice(startxref + (header?.[0].length ?? 0))
    .split('\r\n')
    .slice(0, size);
  expect(entries[0]).toBe('0000000000 65535 f');
  entries.slice(1).forEach((entry, i) => {
    const offset = Number(entry.slice(0, 10));
    expect(text.slice(offset).startsWith(`${String(i + 1)} 0 obj\n`)).toBe(true);
  });
  for (const match of text.matchAll(/<< \/Length (\d+) >>\nstream\n/g)) {
    const start = match.index + match[0].length;
    expect(text.slice(start + Number(match[1]), start + Number(match[1]) + 10)).toBe('\nendstream');
  }
  expect(text).toContain(`/Size ${String(size)} /Root 1 0 R`);
  return { objects: size - 1, text };
}

describe('winAnsi', () => {
  it('maps Latin-1 directly, the euro and dashes to their WinAnsi bytes, the rest to ?', () => {
    expect(winAnsi('Aé€–—…漢')).toEqual([0x41, 0xe9, 0x80, 0x96, 0x97, 0x85, 0x3f]);
    expect(winAnsi('\n')).toEqual([0x3f]);
  });
});

describe('renderPdf', () => {
  it('writes a well-formed file with exact offsets and stream lengths', () => {
    const page = new PdfPage().text(56, 700, 'Hello (world) \\ é', 12).rule(56, 690, 500, 690);
    const { objects, text } = checkStructure(renderPdf([page, new PdfPage()], 'Test'));
    expect(objects).toBe(9);
    expect(text).toContain('/Count 2');
    expect(text).toContain('(Hello \\(world\\) \\\\ \xe9) Tj');
  });

  it('is deterministic', () => {
    const make = () => renderPdf([new PdfPage().text(10, 10, 'Same', 9)], 'Same');
    expect(make().equals(make())).toBe(true);
  });

  it('needs a page', () => {
    expect(() => renderPdf([], 'Empty')).toThrow('at least one page');
  });

  it('measures numeric text with the Helvetica widths', () => {
    expect(numericWidth('€1,234.56', 10)).toBeCloseTo((556 * 7 + 278 * 2) / 100, 6);
    expect(numericWidth('-0', 10)).toBeCloseTo((333 + 556) / 100, 6);
  });
});

describe('invoice formatting', () => {
  it('formats cents with bigint arithmetic', () => {
    expect(formatMoney(123456n, 'EUR')).toBe('€1,234.56');
    expect(formatMoney(5n, 'EUR')).toBe('€0.05');
    expect(formatMoney(-1200n, 'EUR')).toBe('-€12.00');
    expect(formatMoney(900719925474099312n, 'EUR')).toBe('€9,007,199,254,740,993.12');
    expect(formatMoney(100n, 'USD')).toBe('USD 1.00');
  });

  it('formats quantities from their decimal text', () => {
    expect(formatQuantity('1234567.500000000000')).toBe('1,234,567.5');
    expect(formatQuantity('120.000000000000')).toBe('120');
    expect(formatQuantity('0.000000000001')).toBe('0.000000000001');
    expect(formatQuantity('-1500')).toBe('-1,500');
  });

  it('formats dates in UTC', () => {
    expect(formatDate(new Date('2026-12-01T00:00:00.000Z'))).toBe('1 Dec 2026');
  });
});

const INVOICE: InvoiceRecord = {
  id: '0193b2c4-0000-7000-8000-0000000000d1',
  number: 'ACME-2026-000042',
  status: 'paid',
  customerId: '0193b2c4-0000-7000-8000-0000000000c1',
  customerExternalId: 'acme-prod',
  customerName: 'Acme',
  subscriptionId: '0193b2c4-0000-7000-8000-0000000000e1',
  planVersionId: '0193b2c4-0000-7000-8000-0000000000f1',
  periodStart: new Date('2026-11-01T00:00:00.000Z'),
  periodEnd: new Date('2026-12-01T00:00:00.000Z'),
  currency: 'EUR',
  subtotalCents: 1_000_000n,
  totalCents: 990_000n,
  creditedCents: 10_000n,
  finalizedAt: new Date('2026-12-01T00:04:00.000Z'),
  paidAt: new Date('2026-12-02T08:00:00.000Z'),
  voidedAt: null,
  voidReason: null,
  createdAt: new Date('2026-12-01T00:03:00.000Z'),
};

function line(position: number): InvoiceLineRecord {
  return {
    id: `line-${String(position)}`,
    position,
    kind: 'usage',
    description: `Usage line ${String(position)}`,
    chargeId: null,
    metricVersionId: null,
    metricVersion: null,
    quantity: '1000.000000000000',
    freeUnits: null,
    billableQuantity: '1000.000000000000',
    amountExact: '100.000000000000',
    amountCents: 10_000n,
    breakdown: [],
    adjustsPeriodStart: null,
    adjustsInvoiceId: null,
  };
}

describe('invoicePdf', () => {
  const customer = { name: 'Acme', email: 'billing@acme.example', address: null };

  it('lays out the header, lines and totals', () => {
    const { text } = checkStructure(
      invoicePdf({ tenantName: 'Meterline Demo', invoice: INVOICE, lines: [line(1)], customer }),
    );
    for (const expected of [
      '(ACME-2026-000042)',
      '(Paid)',
      '(1 Nov 2026 \x96 1 Dec 2026)',
      '(billing@acme.example)',
      '(Usage line 1)',
      '(1,000)',
      '(\x80100.00)',
      '(-\x80100.00)',
      '(\x809,900.00)',
      '(1 / 1)',
    ]) {
      expect(text).toContain(expected);
    }
    expect(text).not.toContain('carried to the next invoice');
  });

  it('continues the lines on further pages and numbers them', () => {
    const lines = Array.from({ length: 80 }, (_, i) => line(i + 1));
    const { text } = checkStructure(
      invoicePdf({ tenantName: 'Meterline Demo', invoice: INVOICE, lines, customer }),
    );
    const pages = Number(/\/Count (\d+)/.exec(text)?.[1]);
    expect(pages).toBeGreaterThan(1);
    expect(text).toContain(`(${String(pages)} / ${String(pages)})`);
    expect(text).toContain('(Usage line 80)');
  });

  it('names an erased customer by external id and explains a carried negative balance', () => {
    const { text } = checkStructure(
      invoicePdf({
        tenantName: 'Meterline Demo',
        invoice: { ...INVOICE, status: 'finalized', subtotalCents: -500n, totalCents: 0n },
        lines: [],
        customer: { name: null, email: null, address: null },
      }),
    );
    expect(text).toContain('(Customer acme-prod)');
    expect(text).toContain('(The negative balance is carried to the next invoice.)');
  });
});

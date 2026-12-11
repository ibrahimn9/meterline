import type { Tx } from './tx.ts';

export interface InvoiceNumberRequest {
  tenantId: string;
  /** tenants.invoice_prefix */
  prefix: string;
  year: number;
}

const MAX_SEQUENCE = 999_999;

export class InvoiceNumberExhaustedError extends Error {
  constructor(prefix: string, year: number) {
    super(`invoice numbers for ${prefix}-${year} are exhausted (more than ${MAX_SEQUENCE})`);
    this.name = 'InvoiceNumberExhaustedError';
  }
}

/**
 * Gapless invoice number (BR-54, LLD 4 §5): the counter row stays locked until the caller's
 * transaction ends, and a rollback undoes the increment. Call it inside the close transaction.
 */
export async function allocateInvoiceNumber(
  tx: Tx,
  { tenantId, prefix, year }: InvoiceNumberRequest,
): Promise<string> {
  await tx.query(
    `INSERT INTO invoice_number_counters (tenant_id, year, last_value) VALUES ($1, $2, 0)
     ON CONFLICT (tenant_id, year) DO NOTHING`,
    [tenantId, year],
  );
  const {
    rows: [counter],
  } = await tx.query<{ last_value: number }>(
    `UPDATE invoice_number_counters SET last_value = last_value + 1
     WHERE tenant_id = $1 AND year = $2
     RETURNING last_value`,
    [tenantId, year],
  );
  if (!counter) throw new Error('invoice number counter is not visible to this tenant');
  // lpad(…, 6) would truncate a 7-digit value into a duplicate number; stop instead.
  if (counter.last_value > MAX_SEQUENCE) throw new InvoiceNumberExhaustedError(prefix, year);
  return `${prefix}-${year}-${String(counter.last_value).padStart(6, '0')}`;
}

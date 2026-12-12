/**
 * Management API contract: invoice lifecycle (LLD 6 §2 "Invoices and payments", LLD 4 §9).
 * Reasons and notes are required and kept in the audit log; 500 characters is the v1 bound.
 */
import { z } from 'zod';

const reason = z.string().trim().min(1).max(500);

/** FR-INV-09. */
export const voidInvoiceSchema = z.strictObject({ reason });

/** FR-PAY-05: paid outside Stripe, for example by bank transfer. */
export const markInvoicePaidSchema = z.strictObject({ note: reason });

/** FR-INV-08: full or partial, at most the invoice total minus earlier credit notes (BR-55). */
export const createCreditNoteSchema = z
  .strictObject({ amount_cents: z.int().min(1), reason })
  .transform((value) => ({ amountCents: BigInt(value.amount_cents), reason: value.reason }));

export type CreateCreditNoteRequest = z.output<typeof createCreditNoteSchema>;

/**
 * Management API contract: prepaid credit wallets (ADR-028, FR-WAL-01/02, v1.1). Credits are EUR
 * cents, granted by the tenant; a top-up may expire. 10,000,000.00 EUR per grant is the v1.1 bound.
 */
import { z } from 'zod';

export const WALLET_LIMITS = { maxTopUpCents: 1_000_000_000 } as const;

export const createTopUpSchema = z
  .strictObject({
    amount_cents: z.int().min(1).max(WALLET_LIMITS.maxTopUpCents),
    reason: z.string().trim().min(1).max(500),
    /** ISO 8601 with offset; credits can be spent strictly before it (BR-62). */
    expires_at: z.iso.datetime({ offset: true }).optional(),
  })
  .transform((value) => ({
    amountCents: BigInt(value.amount_cents),
    reason: value.reason,
    expiresAt: value.expires_at === undefined ? null : new Date(value.expires_at),
  }));

export type CreateTopUpRequest = z.output<typeof createTopUpSchema>;

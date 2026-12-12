/**
 * Management API contract: customers (LLD 6 §2 "Customers and subscriptions", FR-CUS-01..06).
 * Bounds not given by LLD 1 §3.2 are chosen for v1: names and address lines up to 200
 * characters, emails up to 254 (RFC 5321 path limit).
 */
import { z } from 'zod';

import { customerExternalIdSchema } from './events.ts';

const text = (max: number) => z.string().trim().min(1).max(max);

export const billingAddressSchema = z.strictObject({
  line1: text(200),
  line2: text(200).optional(),
  city: text(200),
  postal_code: text(32).optional(),
  state: text(200).optional(),
  country: z.string().regex(/^[A-Z]{2}$/, 'must be an ISO 3166-1 alpha-2 code'),
});

const contactFields = {
  name: text(200).nullable().optional(),
  email: z.email().max(254).nullable().optional(),
  billing_address: billingAddressSchema.nullable().optional(),
};

/** FR-CUS-01/02: an existing external_id returns that customer unchanged. */
export const createCustomerSchema = z
  .strictObject({ external_id: customerExternalIdSchema, ...contactFields })
  .transform((value) => ({
    externalId: value.external_id,
    name: value.name ?? null,
    email: value.email ?? null,
    billingAddress: value.billing_address ?? null,
  }));

/** FR-CUS-03: the fields given change, null clears one; the external id never changes. */
export const updateCustomerSchema = z
  .strictObject(contactFields)
  .refine((value) => Object.keys(value).length > 0, 'give at least one field to change')
  .transform((value) => ({
    ...(value.name === undefined ? {} : { name: value.name }),
    ...(value.email === undefined ? {} : { email: value.email }),
    ...(value.billing_address === undefined ? {} : { billingAddress: value.billing_address }),
  }));

export type CreateCustomerRequest = z.output<typeof createCustomerSchema>;
export type UpdateCustomerRequest = z.output<typeof updateCustomerSchema>;

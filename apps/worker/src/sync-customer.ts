/**
 * sync_stripe_customer (LLD 5 §A.1, FR-CUS-04): the Stripe customer is created with our ids in its
 * metadata, then kept in step with the name and email; an erasure clears them there too
 * (FR-CUS-06). Stripe is called outside any transaction. A Stripe outage throws, and
 * graphile-worker retries with the same idempotency key.
 */
import { paymentCustomer, setStripeCustomerId } from '@meterline/db';
import type { Db } from '@meterline/db';
import { stripeCustomerKey } from '@meterline/stripe';
import type { StripeGateway } from '@meterline/stripe';
import { z } from 'zod';

export const syncPayloadSchema = z.object({ tenantId: z.uuid(), customerId: z.uuid() });
export type SyncPayload = z.infer<typeof syncPayloadSchema>;

export interface StripeDeps {
  db: Db;
  stripe: StripeGateway;
}

export type SyncOutcome =
  | { kind: 'created'; stripeCustomerId: string }
  | { kind: 'updated'; stripeCustomerId: string }
  | { kind: 'skipped'; reason: 'unknown' | 'erased' };

export async function syncStripeCustomer(
  deps: StripeDeps,
  payload: SyncPayload,
): Promise<SyncOutcome> {
  const { tenantId, customerId } = payload;
  const customer = await deps.db.withTenantTx(tenantId, (tx) =>
    paymentCustomer(tx, tenantId, customerId),
  );
  if (customer === null) return { kind: 'skipped', reason: 'unknown' };
  if (customer.stripeCustomerId !== null) {
    await deps.stripe.updateCustomer(customer.stripeCustomerId, {
      name: customer.name,
      email: customer.email,
    });
    return { kind: 'updated', stripeCustomerId: customer.stripeCustomerId };
  }
  // Erased before Stripe ever heard of it: there is nothing to keep in step.
  if (customer.erased) return { kind: 'skipped', reason: 'erased' };
  const created = await deps.stripe.createCustomer({
    name: customer.name,
    email: customer.email,
    metadata: { meterline_customer_id: customer.id, tenant_id: tenantId },
    idempotencyKey: stripeCustomerKey(customer.id),
  });
  const stored = await deps.db.withTenantTx(tenantId, (tx) =>
    setStripeCustomerId(tx, tenantId, customerId, created.id),
  );
  return { kind: 'created', stripeCustomerId: stored ?? created.id };
}

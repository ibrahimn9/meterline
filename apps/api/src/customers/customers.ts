/**
 * Customers (LLD 6 §2 "Customers and subscriptions", FR-CUS-01..06): create-or-return by
 * external id, list and search, read, update, archive and erase. A customer is addressed by its
 * id or `ext:{external_id}`. Archive and erase drop ingest's acceptance cache entry so the
 * change reaches ingest at once instead of after the cache TTL. Every change of name or email,
 * and an erase, queues sync_stripe_customer in the same transaction (FR-CUS-04, LLD 5 §A.1).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { Controller, Get, Inject, Param, Patch, Post, Req, Res, UseGuards } from '@nestjs/common';
import { createCustomerSchema, updateCustomerSchema } from '@meterline/contracts';
import {
  archiveBlockers,
  enqueueCustomerSync,
  eraseCustomer,
  getCustomer,
  listCustomers,
  liveSubscriptionOf,
  liveSubscriptionsOf,
  recordAudit,
  setCustomerStatus,
  setStripeCustomerId,
  updateCustomer,
  upsertCustomer,
} from '@meterline/db';
import type { CustomerRecord, SubscriptionRecord, Tx } from '@meterline/db';
import { stripeCustomerKey, StripeUnavailableError } from '@meterline/stripe';

import { parseBody, readEmptyBody, readJsonBody } from '../http/body.ts';
import { principalOf, requestIdOf } from '../http/context.ts';
import { AdminGuard, WIRED } from '../http/guard.ts';
import { encodeCursor, pageOf } from '../http/page.ts';
import { ApiProblem } from '../http/problem.ts';
import { runWrite, sendJson } from '../http/write.ts';
import { parseCustomerRef } from '../usage/usage.ts';
import type { WiredApi } from '../wire.ts';

export function renderCustomer(customer: CustomerRecord) {
  return {
    id: customer.id,
    external_id: customer.externalId,
    name: customer.name,
    email: customer.email,
    billing_address: customer.billingAddress,
    status: customer.status,
    has_payment_method: customer.hasPaymentMethod,
    pii_erased_at: customer.piiErasedAt?.toISOString() ?? null,
    created_at: customer.createdAt.toISOString(),
    updated_at: customer.updatedAt.toISOString(),
  };
}

/** Reads add the live subscription, so a customer list can show plans without more calls. */
export function renderCustomerRead(customer: CustomerRecord, live: SubscriptionRecord | null) {
  return {
    ...renderCustomer(customer),
    subscription:
      live === null
        ? null
        : {
            id: live.id,
            status: live.status,
            plan: { code: live.planCode, name: live.planName, version: live.planVersion },
            current_period_start: live.currentPeriodStart.toISOString(),
            current_period_end: live.currentPeriodEnd.toISOString(),
          },
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function notFound(segment: string): ApiProblem {
  return new ApiProblem('not_found', `no customer ${JSON.stringify(segment)}`);
}

/** The customer, locked for the rest of the transaction; a 404 when the tenant has none. */
async function lockedCustomer(tx: Tx, tenantId: string, segment: string): Promise<CustomerRecord> {
  const ref = parseCustomerRef(segment);
  const customer = ref === null ? null : await getCustomer(tx, tenantId, ref, { forUpdate: true });
  if (customer === null) throw notFound(segment);
  return customer;
}

@Controller('v1/customers')
@UseGuards(AdminGuard)
export class CustomersController {
  private readonly wired: WiredApi;
  constructor(@Inject(WIRED) wired: WiredApi) {
    this.wired = wired;
  }

  /** After commit: a failure only leaves the entry to its TTL (LLD 3 §2.3). */
  private async dropAcceptance(tenantId: string, externalId: string): Promise<void> {
    try {
      await this.wired.customerCache.invalidate(tenantId, externalId);
    } catch (error) {
      this.wired.logger.warn({ err: error }, 'customer cache invalidation failed; TTL applies');
    }
  }

  private audit(
    req: IncomingMessage,
    tx: Tx,
    action: string,
    before: CustomerRecord,
    after: CustomerRecord,
  ) {
    const { tenantId, actorType, actorId } = principalOf(req);
    // Status and erasure only: an audit entry must not keep the personal data an erase removes.
    const state = (c: CustomerRecord) => ({ status: c.status, pii_erased: c.piiErasedAt !== null });
    return recordAudit(tx, tenantId, {
      actorType,
      actorId,
      action,
      targetType: 'customer',
      targetId: after.id,
      before: state(before),
      after: state(after),
      requestId: requestIdOf(req),
    });
  }

  /** FR-CUS-01/02: 201 when created, 200 with the existing customer otherwise. */
  @Post()
  async create(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const { tenantId } = principalOf(req);
    const body = await readJsonBody(req);
    const input = parseBody(createCustomerSchema, body.value);
    const response = await runWrite(this.wired.db, req, tenantId, body.bytes, async (tx) => {
      const { customer, created } = await upsertCustomer(tx, tenantId, input);
      if (created) await enqueueCustomerSync(tx, tenantId, customer.id);
      return { status: created ? 201 : 200, body: JSON.stringify(renderCustomer(customer)) };
    });
    sendJson(res, response);
  }

  /** FR-CUS-03: `?q=` searches external id (prefix), name and email; `?status=`. */
  @Get()
  async list(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const { tenantId } = principalOf(req);
    const page = pageOf(req);
    if (page.after !== null && !UUID.test(page.after)) {
      throw new ApiProblem('invalid_request', 'cursor is not one this API returned');
    }
    const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
    const q = query.get('q');
    if (q !== null && (q.length === 0 || q.length > 255)) {
      throw new ApiProblem('invalid_request', 'q must be 1 to 255 characters');
    }
    const status = query.get('status');
    if (status !== null && status !== 'active' && status !== 'archived') {
      throw new ApiProblem('invalid_request', 'status must be active or archived');
    }
    const { customers, hasMore, live } = await this.wired.db.withTenantTx(tenantId, async (tx) => {
      const found = await listCustomers(tx, tenantId, { q, status }, page);
      const ids = found.customers.map((c) => c.id);
      return { ...found, live: await liveSubscriptionsOf(tx, tenantId, ids) };
    });
    const last = customers.at(-1);
    sendJson(res, {
      status: 200,
      body: JSON.stringify({
        data: customers.map((c) => renderCustomerRead(c, live.get(c.id) ?? null)),
        next_cursor: hasMore && last !== undefined ? encodeCursor(last.id) : null,
      }),
    });
  }

  @Get(':customer')
  async read(
    @Param('customer') segment: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const ref = parseCustomerRef(segment);
    const found =
      ref === null
        ? null
        : await this.wired.db.withTenantTx(tenantId, async (tx) => {
            const customer = await getCustomer(tx, tenantId, ref);
            if (customer === null) return null;
            return { customer, live: await liveSubscriptionOf(tx, tenantId, customer.id) };
          });
    if (found === null) throw notFound(segment);
    sendJson(res, {
      status: 200,
      body: JSON.stringify(renderCustomerRead(found.customer, found.live)),
    });
  }

  /** FR-CUS-03. An erased customer's contact data is not entered again (NFR-PRIV-02). */
  @Patch(':customer')
  async update(
    @Param('customer') segment: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const body = await readJsonBody(req);
    const changes = parseBody(updateCustomerSchema, body.value);
    const customer = await this.wired.db.withTenantTx(tenantId, async (tx) => {
      const current = await lockedCustomer(tx, tenantId, segment);
      if (current.piiErasedAt !== null) {
        throw new ApiProblem('customer_erased', 'this customer was erased; create a new one');
      }
      const updated = await updateCustomer(tx, tenantId, current.id, changes);
      if (changes.name !== undefined || changes.email !== undefined) {
        await enqueueCustomerSync(tx, tenantId, current.id);
      }
      return updated;
    });
    sendJson(res, { status: 200, body: JSON.stringify(renderCustomer(customer)) });
  }

  /** FR-CUS-05: archived customers' events are rejected. Archiving twice is a no-op. */
  @Post(':customer/archive')
  async archive(
    @Param('customer') segment: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const bytes = await readEmptyBody(req);
    const changed: string[] = [];
    const response = await runWrite(this.wired.db, req, tenantId, bytes, async (tx) => {
      const current = await lockedCustomer(tx, tenantId, segment);
      if (current.status === 'archived') {
        return { status: 200, body: JSON.stringify(renderCustomer(current)) };
      }
      const blockers = await archiveBlockers(tx, tenantId, current.id);
      if (blockers.liveSubscription || blockers.unpaidInvoices > 0) {
        throw new ApiProblem(
          'customer_not_archivable',
          blockers.liveSubscription
            ? 'terminate the live subscription first'
            : `${String(blockers.unpaidInvoices)} invoice(s) are not paid or voided`,
        );
      }
      const archived = await setCustomerStatus(tx, tenantId, current.id, 'archived');
      await this.audit(req, tx, 'customer.archived', current, archived);
      changed.push(archived.externalId);
      return { status: 200, body: JSON.stringify(renderCustomer(archived)) };
    });
    for (const externalId of changed) await this.dropAcceptance(tenantId, externalId);
    sendJson(res, response);
  }

  /** FR-CUS-06, NFR-PRIV-02: pseudonymize; invoices stay. Erasing twice is a no-op. */
  @Post(':customer/erase')
  async erase(
    @Param('customer') segment: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const bytes = await readEmptyBody(req);
    const changed: string[] = [];
    const response = await runWrite(this.wired.db, req, tenantId, bytes, async (tx) => {
      const current = await lockedCustomer(tx, tenantId, segment);
      if (current.piiErasedAt !== null) {
        return { status: 200, body: JSON.stringify(renderCustomer(current)) };
      }
      const erased = await eraseCustomer(tx, tenantId, current.id);
      await this.audit(req, tx, 'customer.erased', current, erased);
      await enqueueCustomerSync(tx, tenantId, current.id);
      changed.push(current.externalId);
      return { status: 200, body: JSON.stringify(renderCustomer(erased)) };
    });
    for (const externalId of changed) await this.dropAcceptance(tenantId, externalId);
    sendJson(res, response);
  }

  /**
   * LLD 5 §A.1 (design addition): a Stripe-hosted page where the customer saves a card, so card
   * data never reaches Meterline. Creates the Stripe customer first when the sync job has not run
   * yet, under the same idempotency key, so both end with the same Stripe customer.
   */
  @Post(':customer/payment-method-setup')
  async paymentMethodSetup(
    @Param('customer') segment: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    await readEmptyBody(req);
    const ref = parseCustomerRef(segment);
    const customer =
      ref === null
        ? null
        : await this.wired.db.withTenantTx(tenantId, (tx) => getCustomer(tx, tenantId, ref));
    if (customer === null) throw notFound(segment);
    if (customer.piiErasedAt !== null) {
      throw new ApiProblem('customer_erased', 'this customer was erased; create a new one');
    }
    if (customer.status === 'archived') {
      throw new ApiProblem('customer_archived', 'an archived customer is not charged');
    }
    const metadata = { meterline_customer_id: customer.id, tenant_id: tenantId };
    const session = await stripeCall(async () => {
      let stripeId = customer.stripeCustomerId;
      if (stripeId === null) {
        const created = await this.wired.stripe.createCustomer({
          name: customer.name,
          email: customer.email,
          metadata,
          idempotencyKey: stripeCustomerKey(customer.id),
        });
        stripeId =
          (await this.wired.db.withTenantTx(tenantId, (tx) =>
            setStripeCustomerId(tx, tenantId, customer.id, created.id),
          )) ?? created.id;
      }
      const back = `${this.wired.publicAppUrl}/customers/${customer.id}`;
      return this.wired.stripe.createSetupSession({
        customer: stripeId,
        successUrl: `${back}?payment_method=saved`,
        cancelUrl: `${back}?payment_method=cancelled`,
        metadata,
      });
    });
    sendJson(res, {
      status: 200,
      body: JSON.stringify({
        object: 'payment_method_setup',
        customer_id: customer.id,
        url: session.url,
        expires_at: new Date(session.expiresAt * 1000).toISOString(),
      }),
    });
  }
}

/** Stripe down is ours to retry later, not a 500. */
async function stripeCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof StripeUnavailableError) {
      throw new ApiProblem('service_unavailable', 'Stripe is unavailable; try again shortly');
    }
    throw error;
  }
}

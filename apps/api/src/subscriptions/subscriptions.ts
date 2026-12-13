/**
 * Subscriptions (LLD 6 §2, FR-SUB-01..05 and FR-SUB-07; LLD 4 §3.1, §4.3). Every change that
 * ends a period queues its close_period job in the same transaction (ADR-007, ADR-020) and
 * drops ingest's acceptance cache entry for the customer after commit (LLD 3 §2.3).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { Controller, Get, Inject, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import {
  createSubscriptionSchema,
  subscriptionEvent,
  terminateSubscriptionSchema,
  changePlanSchema,
} from '@meterline/contracts';
import {
  billingQueue,
  createSubscription,
  enqueueJob,
  findPlanVersion,
  getCustomer,
  getSubscription,
  liveSubscriptionOf,
  recordAudit,
  tenantGraceHours,
  updateSubscription,
} from '@meterline/db';
import type { SubscriptionRecord, Tx } from '@meterline/db';
import { firstPeriod } from '@meterline/domain';

import { parseBody, readEmptyBody, readJsonBody } from '../http/body.ts';
import { principalOf, requestIdOf } from '../http/context.ts';
import { AdminGuard, WIRED } from '../http/guard.ts';
import { ApiProblem } from '../http/problem.ts';
import { runWrite, sendJson } from '../http/write.ts';
import { parseCustomerRef } from '../usage/usage.ts';
import { emitEvent } from '../webhooks/emit.ts';
import type { WiredApi } from '../wire.ts';

/** Clock skew allowed for a start "now" computed on the caller's machine. */
export const START_SKEW_MS = 5 * 60 * 1000;
const HOUR_MS = 3_600_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function renderSubscription(s: SubscriptionRecord) {
  return {
    id: s.id,
    customer: { id: s.customerId, external_id: s.customerExternalId },
    plan: { code: s.planCode, name: s.planName, version: s.planVersion },
    status: s.status,
    started_at: s.startedAt.toISOString(),
    anchor_day: s.anchorDay,
    current_period_start: s.currentPeriodStart.toISOString(),
    current_period_end: s.currentPeriodEnd.toISOString(),
    terminate_at: s.terminateAt?.toISOString() ?? null,
    terminated_at: s.terminatedAt?.toISOString() ?? null,
    next_plan: s.nextPlan,
    created_at: s.createdAt.toISOString(),
  };
}

/** LLD 4 §4.1: one close job per subscription period, whoever queues it. */
export function closeJobKey(subscriptionId: string, periodStart: Date): string {
  return `close:${subscriptionId}:${periodStart.toISOString()}`;
}

/** Queues the close of the subscription's current period (LLD 4 §4.2, §4.3). */
export async function queueClose(
  tx: Tx,
  tenantId: string,
  subscription: SubscriptionRecord,
  runAt: Date,
  graceHours?: number,
): Promise<void> {
  await enqueueJob(tx, {
    task: 'close_period',
    payload: {
      tenantId,
      subscriptionId: subscription.id,
      periodStart: subscription.currentPeriodStart.toISOString(),
      ...(graceHours === undefined ? {} : { graceHours }),
    },
    runAt,
    jobKey: closeJobKey(subscription.id, subscription.currentPeriodStart),
    queue: billingQueue(tenantId, subscription.id),
  });
}

function notFound(id: string): ApiProblem {
  return new ApiProblem('not_found', `no subscription ${JSON.stringify(id)}`);
}

async function locked(tx: Tx, tenantId: string, id: string): Promise<SubscriptionRecord> {
  const subscription = UUID.test(id)
    ? await getSubscription(tx, tenantId, id, { forUpdate: true })
    : null;
  if (subscription === null) throw notFound(id);
  return subscription;
}

/**
 * ADR-029: until the close of the period a plan change ended, that period's end has passed;
 * terminating, closing early or changing again would move it.
 */
function refusePendingChange(subscription: SubscriptionRecord): void {
  if (subscription.nextPlanVersionId !== null) {
    throw new ApiProblem(
      'plan_change_pending',
      'the plan change closes the current period first; retry after that close',
    );
  }
}

@Controller('v1/subscriptions')
@UseGuards(AdminGuard)
export class SubscriptionsController {
  private readonly wired: WiredApi;
  constructor(@Inject(WIRED) wired: WiredApi) {
    this.wired = wired;
  }

  private async dropAcceptance(tenantId: string, externalIds: string[]): Promise<void> {
    for (const externalId of externalIds) {
      try {
        await this.wired.customerCache.invalidate(tenantId, externalId);
      } catch (error) {
        this.wired.logger.warn({ err: error }, 'customer cache invalidation failed; TTL applies');
      }
    }
  }

  /** FR-SUB-05: every state change is in the audit log. */
  private audit(
    req: IncomingMessage,
    tx: Tx,
    action: string,
    before: SubscriptionRecord | null,
    after: SubscriptionRecord,
  ) {
    const { tenantId, actorType, actorId } = principalOf(req);
    return recordAudit(tx, tenantId, {
      actorType,
      actorId,
      action,
      targetType: 'subscription',
      targetId: after.id,
      before: before === null ? null : renderSubscription(before),
      after: renderSubscription(after),
      requestId: requestIdOf(req),
    });
  }

  /** FR-SUB-01/02/03. */
  @Post()
  async create(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const { tenantId } = principalOf(req);
    const body = await readJsonBody(req);
    const input = parseBody(createSubscriptionSchema, body.value);
    const nowMs = this.wired.clock.nowMs();
    const startMs = input.start ?? nowMs;
    if (startMs < nowMs - START_SKEW_MS) {
      throw new ApiProblem('invalid_request', 'start must not be in the past', [
        { pointer: '/start', message: 'in the past' },
      ]);
    }
    const ref = parseCustomerRef(input.customer);
    const changed: string[] = [];
    const response = await runWrite(this.wired.db, req, tenantId, body.bytes, async (tx) => {
      // The customer row lock serializes subscribing one customer (FR-SUB-02).
      const customer =
        ref === null ? null : await getCustomer(tx, tenantId, ref, { forUpdate: true });
      if (customer === null) {
        throw new ApiProblem('not_found', `no customer ${JSON.stringify(input.customer)}`, [
          { pointer: '/customer', message: 'no such customer' },
        ]);
      }
      if (customer.status === 'archived') {
        throw new ApiProblem('customer_archived', 'an archived customer cannot be subscribed');
      }
      const live = await liveSubscriptionOf(tx, tenantId, customer.id);
      if (live !== null) {
        throw new ApiProblem(
          'subscription_exists',
          `the customer already has subscription ${live.id} (${live.status})`,
        );
      }
      const planVersion = await findPlanVersion(tx, tenantId, input.planCode, input.planVersion);
      if (planVersion === null) {
        throw new ApiProblem(
          'not_found',
          `no plan ${input.planCode}${input.planVersion === null ? '' : ` v${String(input.planVersion)}`}`,
          [
            {
              pointer: input.planVersion === null ? '/plan_code' : '/plan_version',
              message: 'no such plan version',
            },
          ],
        );
      }
      const { anchorDay, period } = firstPeriod(startMs);
      const subscription = await createSubscription(tx, tenantId, {
        customerId: customer.id,
        planVersionId: planVersion.id,
        status: startMs <= nowMs ? 'active' : 'pending',
        startedAt: new Date(startMs),
        anchorDay,
        currentPeriodStart: new Date(period.start),
        currentPeriodEnd: new Date(period.end),
      });
      await this.audit(req, tx, 'subscription.created', null, subscription);
      if (subscription.status === 'active') {
        await emitEvent(
          tx,
          tenantId,
          subscriptionEvent('subscription.started', new Date(nowMs), subscription),
        );
      }
      changed.push(customer.externalId);
      return { status: 201, body: JSON.stringify(renderSubscription(subscription)) };
    });
    await this.dropAcceptance(tenantId, changed);
    sendJson(res, response);
  }

  @Get(':id')
  async read(
    @Param('id') id: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const subscription = UUID.test(id)
      ? await this.wired.db.withTenantTx(tenantId, (tx) => getSubscription(tx, tenantId, id))
      : null;
    if (subscription === null) throw notFound(id);
    sendJson(res, { status: 200, body: JSON.stringify(renderSubscription(subscription)) });
  }

  /**
   * FR-SUB-04, BR-43, LLD 4 §4.3. `now` ends the period at this instant and queues its final
   * invoice after the grace window; `period_end` lets the period run out. A pending
   * subscription ended now has no period to bill.
   */
  @Post(':id/terminate')
  async terminate(
    @Param('id') id: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const body = await readJsonBody(req);
    const { when } = parseBody(terminateSubscriptionSchema, body.value);
    const changed: string[] = [];
    const response = await runWrite(this.wired.db, req, tenantId, body.bytes, async (tx) => {
      const before = await locked(tx, tenantId, id);
      if (before.status === 'terminated') {
        throw new ApiProblem('subscription_terminated', 'the subscription is already terminated');
      }
      refusePendingChange(before);
      const now = new Date(this.wired.clock.nowMs());
      let after: SubscriptionRecord;
      if (when === 'period_end') {
        after = await updateSubscription(tx, tenantId, before.id, {
          status: 'terminating',
          terminateAt: before.currentPeriodEnd,
        });
        await this.audit(req, tx, 'subscription.terminating', before, after);
      } else if (now.getTime() <= before.currentPeriodStart.getTime()) {
        after = await updateSubscription(tx, tenantId, before.id, {
          status: 'terminated',
          terminateAt: now,
          terminatedAt: now,
        });
        await this.audit(req, tx, 'subscription.terminated', before, after);
        await emitEvent(tx, tenantId, subscriptionEvent('subscription.terminated', now, after));
      } else {
        after = await updateSubscription(tx, tenantId, before.id, {
          status: 'terminated',
          currentPeriodEnd: now,
          terminateAt: now,
          terminatedAt: now,
        });
        const grace = await tenantGraceHours(tx, tenantId);
        await queueClose(tx, tenantId, after, new Date(now.getTime() + grace * HOUR_MS));
        await this.audit(req, tx, 'subscription.terminated', before, after);
        await emitEvent(tx, tenantId, subscriptionEvent('subscription.terminated', now, after));
      }
      changed.push(after.customerExternalId);
      return { status: 200, body: JSON.stringify(renderSubscription(after)) };
    });
    await this.dropAcceptance(tenantId, changed);
    sendJson(res, response);
  }

  /**
   * FR-SUB-06 (v1.1, ADR-029): the current period ends now and is invoiced on the old plan after
   * the grace window (base fee prorated by time, usage up to now); the next period starts now on
   * the new plan and runs to the next anchor.
   */
  @Post(':id/change-plan')
  async changePlan(
    @Param('id') id: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const body = await readJsonBody(req);
    const input = parseBody(changePlanSchema, body.value);
    const response = await runWrite(this.wired.db, req, tenantId, body.bytes, async (tx) => {
      const before = await locked(tx, tenantId, id);
      if (before.status === 'terminated') {
        throw new ApiProblem('subscription_terminated', 'the subscription is terminated');
      }
      refusePendingChange(before);
      const now = new Date(this.wired.clock.nowMs());
      if (
        before.status !== 'active' ||
        now.getTime() <= before.currentPeriodStart.getTime() ||
        now.getTime() >= before.currentPeriodEnd.getTime()
      ) {
        throw new ApiProblem(
          'subscription_not_active',
          before.status === 'terminating'
            ? 'the subscription ends at its period end; its plan cannot change'
            : 'the plan can change only inside a running period of an active subscription',
        );
      }
      const planVersion = await findPlanVersion(tx, tenantId, input.planCode, input.planVersion);
      if (planVersion === null) {
        throw new ApiProblem(
          'not_found',
          `no plan ${input.planCode}${input.planVersion === null ? '' : ` v${String(input.planVersion)}`}`,
          [
            {
              pointer: input.planVersion === null ? '/plan_code' : '/plan_version',
              message: 'no such plan version',
            },
          ],
        );
      }
      if (planVersion.id === before.planVersionId) {
        throw new ApiProblem(
          'invalid_request',
          'the subscription is already on this plan version',
          [{ pointer: '/plan_code', message: 'same plan version' }],
        );
      }
      const after = await updateSubscription(tx, tenantId, before.id, {
        status: before.status,
        currentPeriodEnd: now,
        nextPlanVersionId: planVersion.id,
      });
      const grace = await tenantGraceHours(tx, tenantId);
      await queueClose(tx, tenantId, after, new Date(now.getTime() + grace * HOUR_MS));
      await this.audit(req, tx, 'subscription.plan_change_scheduled', before, after);
      return { status: 202, body: JSON.stringify(renderSubscription(after)) };
    });
    sendJson(res, response);
  }

  /**
   * FR-SUB-07 (test mode only): ends the current period now and closes it with grace 0, so a
   * demo gets a real invoice at once. The period after it runs to the next anchor.
   */
  @Post(':id/close-period-now')
  async closePeriodNow(
    @Param('id') id: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    if (this.wired.liveMode) {
      throw new ApiProblem('live_mode', 'close-period-now is refused with live Stripe keys');
    }
    const bytes = await readEmptyBody(req);
    const changed: string[] = [];
    const response = await runWrite(this.wired.db, req, tenantId, bytes, async (tx) => {
      const before = await locked(tx, tenantId, id);
      if (before.status === 'terminated') {
        throw new ApiProblem('subscription_terminated', 'the subscription is terminated');
      }
      refusePendingChange(before);
      const now = new Date(this.wired.clock.nowMs());
      if (before.status === 'pending' || now.getTime() <= before.currentPeriodStart.getTime()) {
        throw new ApiProblem('subscription_not_active', 'the current period has not started yet');
      }
      const after = await updateSubscription(tx, tenantId, before.id, {
        status: before.status,
        currentPeriodEnd: now,
      });
      await queueClose(tx, tenantId, after, now, 0);
      await this.audit(req, tx, 'subscription.period_closed_early', before, after);
      changed.push(after.customerExternalId);
      return { status: 202, body: JSON.stringify(renderSubscription(after)) };
    });
    await this.dropAcceptance(tenantId, changed);
    sendJson(res, response);
  }
}

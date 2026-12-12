/**
 * GET /v1/customers/{id}/usage (FR-USG-01) and /upcoming-invoice (FR-USG-02, LLD 4 §7): the
 * customer's live subscription priced per charge, and the estimate of its next invoice.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { Controller, Get, Inject, Param, Req, Res, UseGuards } from '@nestjs/common';
import {
  findCustomer,
  findPeriodInvoice,
  liveSubscriptionOf,
  loadBillingPlan,
  previousPeriodInvoice,
} from '@meterline/db';
import type { BillingPlan, CustomerSummary, SubscriptionRecord } from '@meterline/db';
import type { Period } from '@meterline/domain';

import { principalOf } from '../http/context.ts';
import { AdminGuard, WIRED } from '../http/guard.ts';
import { stringifyExact } from '../http/json.ts';
import { euros } from '../http/money.ts';
import { ApiProblem } from '../http/problem.ts';
import { sendJson } from '../http/write.ts';
import type { WiredApi } from '../wire.ts';
import {
  chargeUsage,
  estimateInvoice,
  renderChargeUsage,
  renderDraftLine,
} from './period-usage.ts';
import { instantOf, parseCustomerRef } from './usage.ts';

function customerNotFound(segment: string): ApiProblem {
  return new ApiProblem('not_found', `no customer ${JSON.stringify(segment)}`);
}

@Controller('v1/customers/:customer')
@UseGuards(AdminGuard)
export class PeriodUsageController {
  private readonly wired: WiredApi;
  constructor(@Inject(WIRED) wired: WiredApi) {
    this.wired = wired;
  }

  /** The customer and its live, started subscription; 404 or 409 otherwise. */
  private async live(
    tenantId: string,
    segment: string,
  ): Promise<{ customer: CustomerSummary; subscription: SubscriptionRecord }> {
    const ref = parseCustomerRef(segment);
    if (ref === null) throw customerNotFound(segment);
    const found = await this.wired.db.withTenantTx(tenantId, async (tx) => {
      const customer = await findCustomer(tx, tenantId, ref);
      if (customer === null) return null;
      return { customer, subscription: await liveSubscriptionOf(tx, tenantId, customer.id) };
    });
    if (found === null) throw customerNotFound(segment);
    const { customer, subscription } = found;
    if (subscription === null || subscription.status === 'pending') {
      throw new ApiProblem(
        'subscription_not_active',
        'the customer has no subscription with a running period',
      );
    }
    return { customer, subscription };
  }

  /**
   * FR-USG-01: `?period=current` (default) counts up to now; `previous` is the period invoiced
   * last; an ISO instant names a period by its start (the current one, or an invoiced one).
   * Past periods are counted with the events as they are now, late ones included.
   */
  @Get('usage')
  async usage(
    @Param('customer') segment: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
    const periodText = query.get('period') ?? 'current';
    const requested =
      periodText === 'current' || periodText === 'previous'
        ? periodText
        : instantOf('period', periodText);
    const { customer, subscription: sub } = await this.live(tenantId, segment);
    const nowMs = this.wired.clock.nowMs();

    const target = await this.wired.db.withTenantTx(
      tenantId,
      async (tx): Promise<{ period: Period; plan: BillingPlan | null } | null> => {
        const current = {
          start: sub.currentPeriodStart.getTime(),
          end: sub.currentPeriodEnd.getTime(),
        };
        if (requested === 'current' || requested === current.start) {
          return { period: current, plan: await loadBillingPlan(tx, tenantId, sub.planVersionId) };
        }
        const invoice =
          requested === 'previous'
            ? await previousPeriodInvoice(tx, tenantId, sub.id, sub.currentPeriodStart)
            : await findPeriodInvoice(tx, tenantId, sub.id, new Date(requested));
        if (invoice === null) return null;
        return {
          period: { start: invoice.periodStart.getTime(), end: invoice.periodEnd.getTime() },
          plan: await loadBillingPlan(tx, tenantId, invoice.planVersionId),
        };
      },
    );
    if (target === null || target.plan === null) {
      throw new ApiProblem(
        'not_found',
        `the subscription has no period ${JSON.stringify(periodText)}`,
      );
    }
    const usageTo = Math.max(target.period.start + 1, Math.min(nowMs, target.period.end));
    const usage = await chargeUsage(this.wired, tenantId, customer.id, target.plan, {
      start: target.period.start,
      end: usageTo,
    });
    const totalCents = usage.reduce((sum, u) => sum + u.priced.amountCents, 0n);
    sendJson(res, {
      status: 200,
      body: stringifyExact({
        customer: { id: customer.id, external_id: customer.externalId },
        subscription_id: sub.id,
        period_start: new Date(target.period.start).toISOString(),
        period_end: new Date(target.period.end).toISOString(),
        usage_to: new Date(usageTo).toISOString(),
        charges: usage.map(renderChargeUsage),
        usage_total_cents: totalCents,
        usage_total: euros(totalCents),
      }),
    });
  }

  /** FR-USG-02, LLD 4 §7: labelled an estimate, cached for 30 s per customer. */
  @Get('upcoming-invoice')
  async upcoming(
    @Param('customer') segment: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const { customer, subscription: sub } = await this.live(tenantId, segment);
    const cached = await this.wired.estimateCache
      .get(tenantId, customer.id)
      .catch((error: unknown) => {
        this.wired.logger.warn({ err: error }, 'estimate cache unavailable; computing');
        return null;
      });
    if (cached !== null) {
      sendJson(res, { status: 200, body: cached });
      return;
    }
    const nowMs = this.wired.clock.nowMs();
    const estimate = await estimateInvoice(this.wired, tenantId, sub, nowMs);
    const versions = new Map(
      estimate.plan.charges.map((c) => [c.metricVersionId, c.metricVersion]),
    );
    const { draft } = estimate;
    const body = stringifyExact({
      estimate: true,
      computed_at: new Date(nowMs).toISOString(),
      customer: { id: customer.id, external_id: customer.externalId },
      subscription_id: sub.id,
      period_start: new Date(estimate.period.start).toISOString(),
      period_end: new Date(estimate.period.end).toISOString(),
      usage_to: new Date(estimate.usageTo).toISOString(),
      currency: estimate.plan.currency,
      subtotal_cents: draft.subtotalCents,
      subtotal: euros(draft.subtotalCents),
      total_cents: draft.totalCents,
      total: euros(draft.totalCents),
      lines: draft.lines.map((line, i) => renderDraftLine(line, i + 1, versions)),
    });
    await this.wired.estimateCache.set(tenantId, customer.id, body).catch((error: unknown) => {
      this.wired.logger.warn({ err: error }, 'estimate cache unavailable; not cached');
    });
    sendJson(res, { status: 200, body });
  }
}

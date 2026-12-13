/**
 * Usage thresholds of a customer (ADR-027, FR-ALR-01, v1.1): create, list and delete. The worker's
 * cron measures them and sends `usage.threshold_reached` once per period; this controller shows
 * the trigger each one resolves to under the customer's current plan, and when it last fired.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { Controller, Delete, Get, Inject, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { createUsageThresholdSchema } from '@meterline/contracts';
import {
  countUsageThresholds,
  deleteUsageThreshold,
  getCustomer,
  getMetric,
  getUsageThreshold,
  insertUsageThreshold,
  listUsageThresholds,
  liveSubscriptionOf,
  loadBillingPlan,
  MAX_THRESHOLDS_PER_CUSTOMER,
  recordAudit,
  thresholdCharge,
} from '@meterline/db';
import type { BillingPlan, CustomerRecord, Tx, UsageThresholdRecord } from '@meterline/db';
import { decimal, resolveThreshold, toDecimalString } from '@meterline/domain';

import { parseBody, readJsonBody } from '../http/body.ts';
import { principalOf, requestIdOf } from '../http/context.ts';
import { AdminGuard, WIRED } from '../http/guard.ts';
import { ApiProblem } from '../http/problem.ts';
import { runWrite, sendJson } from '../http/write.ts';
import type { WiredApi } from '../wire.ts';
import { parseCustomerRef } from './usage.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** numeric text as PostgreSQL prints it ("1000.000000000000"), in the plain form the API sends. */
const plain = (text: string | null) => (text === null ? null : toDecimalString(decimal(text)));

export function renderThreshold(
  threshold: UsageThresholdRecord,
  customer: { id: string; externalId: string },
  plan: BillingPlan | null,
) {
  const charge = thresholdCharge(plan, threshold.metricCode);
  const resolved = resolveThreshold(threshold, charge?.freeUnits ?? null);
  const reached = threshold.lastReached;
  return {
    id: threshold.id,
    object: 'usage_threshold' as const,
    customer: { id: customer.id, external_id: customer.externalId },
    metric_code: threshold.metricCode,
    kind: threshold.kind,
    value: plain(threshold.value),
    percent: plain(threshold.percent),
    allowance: plain(threshold.allowance),
    trigger: resolved === null ? null : toDecimalString(resolved.trigger),
    last_reached:
      reached === null
        ? null
        : {
            period_start: reached.periodStart.toISOString(),
            threshold: plain(reached.trigger),
            quantity: plain(reached.quantity),
            reached_at: reached.reachedAt.toISOString(),
          },
    created_at: threshold.createdAt.toISOString(),
  };
}

function customerNotFound(segment: string): ApiProblem {
  return new ApiProblem('not_found', `no customer ${JSON.stringify(segment)}`);
}

async function customerOf(
  tx: Tx,
  tenantId: string,
  segment: string,
  options: { forUpdate?: boolean } = {},
): Promise<CustomerRecord> {
  const ref = parseCustomerRef(segment);
  const customer = ref === null ? null : await getCustomer(tx, tenantId, ref, options);
  if (customer === null) throw customerNotFound(segment);
  return customer;
}

/** The plan of the customer's live subscription, which percent thresholds may take units from. */
async function livePlan(tx: Tx, tenantId: string, customerId: string): Promise<BillingPlan | null> {
  const live = await liveSubscriptionOf(tx, tenantId, customerId);
  return live === null ? null : loadBillingPlan(tx, tenantId, live.planVersionId);
}

@Controller('v1/customers/:customer/usage-thresholds')
@UseGuards(AdminGuard)
export class UsageThresholdsController {
  private readonly wired: WiredApi;
  constructor(@Inject(WIRED) wired: WiredApi) {
    this.wired = wired;
  }

  private audit(
    req: IncomingMessage,
    tx: Tx,
    action: string,
    target: UsageThresholdRecord,
    before: unknown,
    after: unknown,
  ) {
    const { tenantId, actorType, actorId } = principalOf(req);
    return recordAudit(tx, tenantId, {
      actorType,
      actorId,
      action,
      targetType: 'usage_threshold',
      targetId: target.id,
      before,
      after,
      requestId: requestIdOf(req),
    });
  }

  @Post()
  async create(
    @Param('customer') segment: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const body = await readJsonBody(req);
    const input = parseBody(createUsageThresholdSchema, body.value);
    const response = await runWrite(this.wired.db, req, tenantId, body.bytes, async (tx) => {
      // Locked, so two creates cannot both pass the per-customer limit.
      const customer = await customerOf(tx, tenantId, segment, { forUpdate: true });
      const metric = await getMetric(tx, tenantId, input.metricCode);
      if (metric === null) {
        throw new ApiProblem('invalid_request', `no metric ${JSON.stringify(input.metricCode)}`, [
          { pointer: '/metric_code', message: 'no metric with this code' },
        ]);
      }
      if ((await countUsageThresholds(tx, tenantId, customer.id)) >= MAX_THRESHOLDS_PER_CUSTOMER) {
        throw new ApiProblem(
          'invalid_request',
          `a customer has at most ${String(MAX_THRESHOLDS_PER_CUSTOMER)} usage thresholds`,
        );
      }
      const threshold = await insertUsageThreshold(tx, tenantId, {
        customerId: customer.id,
        metricId: metric.id,
        kind: input.kind,
        value: input.value,
        percent: input.percent,
        allowance: input.allowance,
      });
      const rendered = renderThreshold(
        threshold,
        customer,
        await livePlan(tx, tenantId, customer.id),
      );
      await this.audit(req, tx, 'usage_threshold.created', threshold, null, rendered);
      return { status: 201, body: JSON.stringify(rendered) };
    });
    sendJson(res, response);
  }

  @Get()
  async list(
    @Param('customer') segment: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const data = await this.wired.db.withTenantTx(tenantId, async (tx) => {
      const customer = await customerOf(tx, tenantId, segment);
      const plan = await livePlan(tx, tenantId, customer.id);
      const thresholds = await listUsageThresholds(tx, tenantId, customer.id);
      return thresholds.map((threshold) => renderThreshold(threshold, customer, plan));
    });
    sendJson(res, { status: 200, body: JSON.stringify({ data, next_cursor: null }) });
  }

  @Delete(':id')
  async remove(
    @Param('customer') segment: string,
    @Param('id') id: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const response = await this.wired.db.withTenantTx(tenantId, async (tx) => {
      const customer = await customerOf(tx, tenantId, segment);
      const threshold = UUID.test(id)
        ? await getUsageThreshold(tx, tenantId, customer.id, id.toLowerCase())
        : null;
      if (threshold === null) {
        throw new ApiProblem('not_found', `no usage threshold ${JSON.stringify(id)}`);
      }
      const before = renderThreshold(threshold, customer, null);
      await deleteUsageThreshold(tx, tenantId, customer.id, threshold.id);
      await this.audit(req, tx, 'usage_threshold.deleted', threshold, before, null);
      return {
        status: 200,
        body: JSON.stringify({ id: threshold.id, object: 'usage_threshold', deleted: true }),
      };
    });
    sendJson(res, response);
  }
}

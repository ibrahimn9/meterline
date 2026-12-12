/**
 * Plans (LLD 6 §2 Catalog and §3; FR-PLN-01..06, BR-20): create with version 1, list, read with
 * history, and new versions. Versions and charges are immutable; subscriptions stay on the
 * version they were created on until migrated (FR-PLN-06). Every write is audited (FR-AUD-01).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import { Controller, Get, Inject, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { createPlanSchema, metricCodeSchema, planVersionSchema } from '@meterline/contracts';
import type { ChargeConfigRequest, ChargeRequest } from '@meterline/contracts';
import { addPlanVersion, createPlan, getPlan, listPlans, recordAudit } from '@meterline/db';
import type {
  ChargeInput,
  ChargeRecord,
  PlanRecord,
  PlanVersionRecord,
  PlanWriteResult,
  Tx,
} from '@meterline/db';
import {
  Decimal,
  decodeChargeConfig,
  encodeChargeConfig,
  InvalidChargeConfigError,
  validateChargeConfig,
} from '@meterline/domain';
import type { ChargeConfig, PricingModel, StoredChargeConfig } from '@meterline/domain';

import { parseBody, pointer, readJsonBody } from '../http/body.ts';
import { principalOf, requestIdOf } from '../http/context.ts';
import { AdminGuard, WIRED } from '../http/guard.ts';
import { encodeCursor, pageOf } from '../http/page.ts';
import { ApiProblem } from '../http/problem.ts';
import { runWrite, sendJson } from '../http/write.ts';
import type { WiredApi } from '../wire.ts';

/** The contract's snake_case config as the domain's ChargeConfig. */
export function toChargeConfig(request: ChargeConfigRequest): ChargeConfig {
  const d = (text: string) => new Decimal(text);
  switch (request.model) {
    case 'flat':
      return { model: 'flat', amount: d(request.config.amount) };
    case 'per_unit':
      return { model: 'per_unit', unitPrice: d(request.config.unit_price) };
    case 'graduated':
    case 'volume':
      return {
        model: request.model,
        tiers: request.config.tiers.map((tier) => ({
          upTo: tier.up_to === null ? null : d(tier.up_to),
          unitPrice: d(tier.unit_price),
          ...(tier.flat_fee === undefined ? {} : { flatFee: d(tier.flat_fee) }),
        })),
      };
    case 'package':
      return {
        model: 'package',
        packageSize: d(request.config.package_size),
        packagePrice: d(request.config.package_price),
      };
  }
}

const SNAKE: Record<string, string> = {
  upTo: 'up_to',
  unitPrice: 'unit_price',
  flatFee: 'flat_fee',
  packageSize: 'package_size',
  packagePrice: 'package_price',
};

/**
 * LLD 4 §2.1 on every charge. All problems of all charges come back at once, as 422 with
 * pointers into the request (LLD 6 §1 example: /charges/0/config/tiers).
 */
export function checkCharges(charges: readonly ChargeConfigRequest[]): ChargeConfig[] {
  const errors: { pointer: string; message: string }[] = [];
  const configs = charges.map((charge, index) => {
    const config = toChargeConfig(charge);
    try {
      validateChargeConfig(config);
    } catch (error) {
      if (!(error instanceof InvalidChargeConfigError)) throw error;
      for (const issue of error.issues) {
        const path = ['charges', String(index), 'config', ...issue.path.map((s) => SNAKE[s] ?? s)];
        errors.push({ pointer: pointer(path), message: issue.message });
      }
    }
    return config;
  });
  if (errors.length > 0) {
    throw new ApiProblem('invalid_charge_config', 'a charge config breaks a pricing rule', errors);
  }
  return configs;
}

function chargeInputs(charges: readonly ChargeRequest[]): ChargeInput[] {
  const configs = checkCharges(charges);
  return charges.map((charge, index) => {
    const config = configs[index];
    if (config === undefined) throw new Error('one config per charge');
    return {
      metricCode: charge.metricCode,
      metricVersion: charge.metricVersion,
      model: charge.model,
      freeUnits: charge.freeUnits,
      config: encodeChargeConfig(config),
    };
  });
}

/** Plain decimal text; amounts of money keep at least two decimals ("49.00"). */
function decimalText(text: string, minDecimals = 0): string {
  const value = new Decimal(text);
  return value.decimalPlaces() < minDecimals ? value.toFixed(minDecimals) : value.toFixed();
}

function renderConfig(model: PricingModel, stored: unknown) {
  // Decoding validates again: a stored config is never shown or billed unchecked.
  const config: StoredChargeConfig = encodeChargeConfig(decodeChargeConfig(model, stored));
  const money = (text: string) => decimalText(text, 2);
  if ('amount' in config) return { amount: money(config.amount) };
  if ('unitPrice' in config) return { unit_price: config.unitPrice };
  if ('tiers' in config) {
    return {
      tiers: config.tiers.map((tier) => ({
        up_to: tier.upTo,
        unit_price: tier.unitPrice,
        ...(tier.flatFee === undefined ? {} : { flat_fee: money(tier.flatFee) }),
      })),
    };
  }
  return { package_size: config.packageSize, package_price: money(config.packagePrice) };
}

function renderCharge(charge: ChargeRecord) {
  return {
    id: charge.id,
    position: charge.position,
    metric_code: charge.metricCode,
    metric_version: charge.metricVersion,
    model: charge.model,
    free_units: decimalText(charge.freeUnits),
    config: renderConfig(charge.model, charge.config),
  };
}

function renderVersion(version: PlanVersionRecord) {
  return {
    id: version.id,
    version: version.version,
    base_fee: decimalText(version.baseFee, 2),
    created_at: version.createdAt.toISOString(),
    charges: version.charges.map(renderCharge),
  };
}

export function renderPlan(plan: PlanRecord) {
  const current = plan.versions.at(-1);
  return {
    id: plan.id,
    code: plan.code,
    name: plan.name,
    currency: plan.currency,
    interval: 'monthly',
    created_at: plan.createdAt.toISOString(),
    current_version: current === undefined ? null : renderVersion(current),
    versions: plan.versions.map(renderVersion),
  };
}

function codeOf(code: string): string {
  if (!metricCodeSchema.safeParse(code).success) {
    throw new ApiProblem('invalid_request', 'a plan code matches ^[a-z0-9_]{1,64}$');
  }
  return code;
}

function notFound(code: string): ApiProblem {
  return new ApiProblem('not_found', `no plan with code ${JSON.stringify(code)}`);
}

/** A refused write as its problem; the transaction rolls back with it. */
function planOf(result: PlanWriteResult, code: string): PlanRecord {
  switch (result.kind) {
    case 'ok':
      return result.plan;
    case 'exists':
      throw new ApiProblem('already_exists', `a plan with code ${JSON.stringify(code)} exists`);
    case 'not_found':
      throw notFound(code);
    case 'unknown_metric':
      throw new ApiProblem(
        'unknown_metric',
        `charges[${String(result.index)}] names a metric or metric version this tenant does not have`,
        [
          {
            pointer: `/charges/${String(result.index)}/metric_code`,
            message: 'no such metric version',
          },
        ],
      );
  }
}

@Controller('v1/plans')
@UseGuards(AdminGuard)
export class PlansController {
  private readonly wired: WiredApi;
  constructor(@Inject(WIRED) wired: WiredApi) {
    this.wired = wired;
  }

  private audit(
    req: IncomingMessage,
    tx: Tx,
    entry: { action: string; plan: PlanRecord; before: unknown },
  ) {
    const { tenantId, actorType, actorId } = principalOf(req);
    const current = entry.plan.versions.at(-1);
    return recordAudit(tx, tenantId, {
      actorType,
      actorId,
      action: entry.action,
      targetType: 'plan',
      targetId: entry.plan.id,
      before: entry.before,
      after: current === undefined ? null : renderVersion(current),
      requestId: requestIdOf(req),
    });
  }

  /** FR-PLN-01..05. */
  @Post()
  async create(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const { tenantId } = principalOf(req);
    const body = await readJsonBody(req);
    const input = parseBody(createPlanSchema, body.value);
    const charges = chargeInputs(input.charges);
    const response = await runWrite(this.wired.db, req, tenantId, body.bytes, async (tx) => {
      const plan = planOf(await createPlan(tx, tenantId, { ...input, charges }), input.code);
      await this.audit(req, tx, { action: 'plan.created', plan, before: null });
      return { status: 201, body: JSON.stringify(renderPlan(plan)) };
    });
    sendJson(res, response);
  }

  @Get()
  async list(@Req() req: IncomingMessage, @Res() res: ServerResponse): Promise<void> {
    const { tenantId } = principalOf(req);
    const page = pageOf(req);
    const { plans, hasMore } = await this.wired.db.withTenantTx(tenantId, (tx) =>
      listPlans(tx, tenantId, page),
    );
    const last = plans.at(-1);
    sendJson(res, {
      status: 200,
      body: JSON.stringify({
        data: plans.map(renderPlan),
        next_cursor: hasMore && last !== undefined ? encodeCursor(last.code) : null,
      }),
    });
  }

  @Get(':code')
  async read(
    @Param('code') code: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const plan = await this.wired.db.withTenantTx(tenantId, (tx) =>
      getPlan(tx, tenantId, codeOf(code)),
    );
    if (plan === null) throw notFound(code);
    sendJson(res, { status: 200, body: JSON.stringify(renderPlan(plan)) });
  }

  /** FR-PLN-06, BR-20. */
  @Post(':code/versions')
  async addVersion(
    @Param('code') code: string,
    @Req() req: IncomingMessage,
    @Res() res: ServerResponse,
  ): Promise<void> {
    const { tenantId } = principalOf(req);
    const planCode = codeOf(code);
    const body = await readJsonBody(req);
    const input = parseBody(planVersionSchema, body.value);
    const charges = chargeInputs(input.charges);
    const response = await runWrite(this.wired.db, req, tenantId, body.bytes, async (tx) => {
      const before = await getPlan(tx, tenantId, planCode);
      const previous = before?.versions.at(-1);
      const plan = planOf(
        await addPlanVersion(tx, tenantId, planCode, { baseFee: input.baseFee, charges }),
        planCode,
      );
      await this.audit(req, tx, {
        action: 'plan.version_created',
        plan,
        before: previous === undefined ? null : renderVersion(previous),
      });
      return { status: 201, body: JSON.stringify(renderPlan(plan)) };
    });
    sendJson(res, response);
  }
}

/**
 * Management API contract: plans and the pricing preview (LLD 6 §2 Catalog and §3; FR-PLN-01..07).
 * JSON uses snake_case and every price or quantity is a decimal string (LLD 6 §1 "Money"). These
 * schemas check form only; the pricing rules of LLD 4 §2.1 (increasing tiers, package size > 0)
 * are the domain's validateChargeConfig.
 */
import { z } from 'zod';

import { metricCodeSchema } from './events.ts';

/** Not in the LLD, chosen for v1 to keep a plan version and a preview small. */
export const PLAN_LIMITS = { maxCharges: 20, maxTiers: 50, maxCurvePoints: 100 } as const;

/** ≥ 0 with at most 12 decimals (FR-PLN-05, BR-01); 18 integer digits fit numeric(30,12). */
export const priceSchema = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,17})(\.[0-9]{1,12})?$/, 'must be a decimal string ≥ 0, ≤ 12 decimals');

/** A unit count: ≥ 0, at most 12 decimals; 26 integer digits fit numeric(38,12). */
export const quantitySchema = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,25})(\.[0-9]{1,12})?$/, 'must be a decimal string ≥ 0, ≤ 12 decimals');

const tierSchema = z.strictObject({
  up_to: quantitySchema.nullable(),
  unit_price: priceSchema,
  flat_fee: priceSchema.optional(),
});
const tiersSchema = z.array(tierSchema).min(1).max(PLAN_LIMITS.maxTiers);

/** BR-30 to BR-34: one config shape per model. */
export const chargeConfigFields = z.discriminatedUnion('model', [
  z.strictObject({ model: z.literal('flat'), config: z.strictObject({ amount: priceSchema }) }),
  z.strictObject({
    model: z.literal('per_unit'),
    config: z.strictObject({ unit_price: priceSchema }),
  }),
  z.strictObject({ model: z.literal('graduated'), config: z.strictObject({ tiers: tiersSchema }) }),
  z.strictObject({ model: z.literal('volume'), config: z.strictObject({ tiers: tiersSchema }) }),
  z.strictObject({
    model: z.literal('package'),
    config: z.strictObject({ package_size: quantitySchema, package_price: priceSchema }),
  }),
]);

export type ChargeConfigRequest = z.output<typeof chargeConfigFields>;

/**
 * A charge (FR-PLN-02): metric, free units, model and config. The config is checked against its
 * model's shape after the model itself, so its errors point under /config.
 */
export const chargeRequestSchema = z
  .strictObject({
    metric_code: metricCodeSchema,
    /** Default: the metric's current version when the plan version is created. */
    metric_version: z.int().min(1).max(2_147_483_647).optional(),
    /** BR-36: subtracted before pricing. */
    free_units: quantitySchema.optional(),
    model: z.enum(['flat', 'per_unit', 'graduated', 'volume', 'package']),
    config: z.unknown(),
  })
  .transform((value, ctx) => {
    const parsed = chargeConfigFields.safeParse({ model: value.model, config: value.config });
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ code: 'custom', message: issue.message, path: issue.path });
      }
      return z.NEVER;
    }
    return {
      metricCode: value.metric_code,
      metricVersion: value.metric_version ?? null,
      freeUnits: value.free_units ?? '0',
      ...parsed.data,
    };
  });

export type ChargeRequest = z.output<typeof chargeRequestSchema>;

/** One charge per metric in a plan version, so an invoice has one line per metric. */
const chargesSchema = z
  .array(chargeRequestSchema)
  .max(PLAN_LIMITS.maxCharges)
  .superRefine((charges, ctx) => {
    const seen = new Set<string>();
    charges.forEach((charge, index) => {
      if (seen.has(charge.metricCode)) {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'metric_code'],
          message: 'a plan version charges each metric at most once',
        });
      }
      seen.add(charge.metricCode);
    });
  });

const versionFields = {
  /** FR-PLN-01: optional base fee. */
  base_fee: priceSchema.optional(),
  charges: chargesSchema.optional(),
};

/** FR-PLN-06: a new version replaces the base fee and the charges; code, name, currency stay. */
export const planVersionSchema = z
  .strictObject(versionFields)
  .transform((value) => ({ baseFee: value.base_fee ?? '0', charges: value.charges ?? [] }));

/** FR-PLN-01: EUR only and monthly only in v1 (BR-04); both may be given and are checked. */
export const createPlanSchema = z
  .strictObject({
    code: metricCodeSchema,
    name: z.string().trim().min(1).max(200),
    currency: z.literal('EUR').optional(),
    interval: z.literal('monthly').optional(),
    ...versionFields,
  })
  .transform((value) => ({
    code: value.code,
    name: value.name,
    currency: 'EUR' as const,
    baseFee: value.base_fee ?? '0',
    charges: value.charges ?? [],
  }));

export type CreatePlanRequest = z.output<typeof createPlanSchema>;
export type PlanVersionRequest = z.output<typeof planVersionSchema>;

/** A draft charge priced at one quantity (FR-PLN-07); the metric code is only a label. */
const previewChargeSchema = z
  .strictObject({
    metric_code: metricCodeSchema.optional(),
    free_units: quantitySchema.optional(),
    /** The period aggregate to price. */
    quantity: quantitySchema,
    model: z.enum(['flat', 'per_unit', 'graduated', 'volume', 'package']),
    config: z.unknown(),
  })
  .transform((value, ctx) => {
    const parsed = chargeConfigFields.safeParse({ model: value.model, config: value.config });
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ code: 'custom', message: issue.message, path: issue.path });
      }
      return z.NEVER;
    }
    return {
      metricCode: value.metric_code ?? null,
      freeUnits: value.free_units ?? '0',
      quantity: value.quantity,
      ...parsed.data,
    };
  });

/**
 * POST /v1/pricing/preview (FR-PLN-07, blueprint S5): a draft plan's charges each priced at a
 * quantity, plus the base fee; optionally one charge's price curve from 0 to `max`.
 */
export const pricingPreviewSchema = z
  .strictObject({
    base_fee: priceSchema.optional(),
    charges: z.array(previewChargeSchema).min(1).max(PLAN_LIMITS.maxCharges),
    curve: z
      .strictObject({
        charge: z
          .int()
          .min(0)
          .max(PLAN_LIMITS.maxCharges - 1),
        max: quantitySchema,
        points: z.int().min(2).max(PLAN_LIMITS.maxCurvePoints),
      })
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (value.curve !== undefined && value.curve.charge >= value.charges.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['curve', 'charge'],
        message: 'no charge at this index',
      });
    }
  })
  .transform((value) => ({
    baseFee: value.base_fee ?? '0',
    charges: value.charges,
    curve: value.curve ?? null,
  }));

export type PricingPreviewRequest = z.output<typeof pricingPreviewSchema>;

/**
 * Management API contract: usage thresholds (ADR-027, FR-ALR-01, v1.1). Quantities and the
 * percentage are decimal strings (LLD 6 §1 "Money"), never JSON numbers.
 */
import { z } from 'zod';

import { metricCodeSchema } from './events.ts';
import { quantitySchema } from './plans.ts';

const positive = (schema: z.ZodString) =>
  schema.refine((value) => /[1-9]/.test(value), 'must be greater than 0');

const positiveQuantity = positive(quantitySchema);

/** numeric(9,4): up to 10,000 %, so "alert at 3× the allowance" can be expressed. */
const percentSchema = positive(
  z
    .string()
    .regex(/^(0|[1-9][0-9]{0,4})(\.[0-9]{1,4})?$/, 'must be a decimal string, ≤ 4 decimals'),
).refine((value) => Number(value) <= 10_000, 'must be at most 10000');

export const createUsageThresholdSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({
      metric_code: metricCodeSchema,
      kind: z.literal('absolute'),
      value: positiveQuantity,
    }),
    z.strictObject({
      metric_code: metricCodeSchema,
      kind: z.literal('percent'),
      percent: percentSchema,
      /** Omitted: the free units of the plan charge on this metric, as the plan stands. */
      allowance: positiveQuantity.optional(),
    }),
  ])
  .transform((input) =>
    input.kind === 'absolute'
      ? {
          metricCode: input.metric_code,
          kind: input.kind,
          value: input.value,
          percent: null,
          allowance: null,
        }
      : {
          metricCode: input.metric_code,
          kind: input.kind,
          value: null,
          percent: input.percent,
          allowance: input.allowance ?? null,
        },
  );

export type CreateUsageThresholdRequest = z.output<typeof createUsageThresholdSchema>;

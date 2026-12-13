/** Management API contract: subscriptions (LLD 6 §2, FR-SUB-01..07). */
import { z } from 'zod';

import { metricCodeSchema } from './events.ts';

/** FR-SUB-01: the customer by id or `ext:{external_id}`, a plan and an optional start. */
export const createSubscriptionSchema = z
  .strictObject({
    customer: z.string().min(1).max(300),
    plan_code: metricCodeSchema,
    /** Default: the plan's current version. */
    plan_version: z.int().min(1).max(2_147_483_647).optional(),
    /** Default: now. An ISO 8601 instant with an offset; not in the past. */
    start: z.iso.datetime({ offset: true }).optional(),
  })
  .transform((value) => ({
    customer: value.customer,
    planCode: value.plan_code,
    planVersion: value.plan_version ?? null,
    start: value.start === undefined ? null : Date.parse(value.start),
  }));

/** FR-SUB-04. */
export const terminateSubscriptionSchema = z.strictObject({
  when: z.enum(['now', 'period_end']),
});

/** FR-SUB-06 (v1.1, ADR-029): takes effect now; the plan's current version by default. */
export const changePlanSchema = z
  .strictObject({
    plan_code: metricCodeSchema,
    plan_version: z.int().min(1).max(2_147_483_647).optional(),
  })
  .transform((value) => ({ planCode: value.plan_code, planVersion: value.plan_version ?? null }));

export type ChangePlanRequest = z.output<typeof changePlanSchema>;
export type CreateSubscriptionRequest = z.output<typeof createSubscriptionSchema>;

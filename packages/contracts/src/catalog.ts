/**
 * Management API contract: metrics (LLD 6 §2 Catalog, FR-MET-01..05). Field rules follow
 * LLD 1 §3.3: code ^[a-z0-9_]{1,64}$, property ^[A-Za-z0-9_]{1,64}$, and a property exactly when
 * the aggregation is not count.
 */
import { z } from 'zod';

import { metricCodeSchema } from './events.ts';

export const AGGREGATIONS = ['count', 'sum', 'max', 'unique_count'] as const;

/** An event property name a metric aggregates, filters or groups by (LLD 1 §3.3). */
export const propertyNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9_]{1,64}$/, 'must match ^[A-Za-z0-9_]{1,64}$');

/** Limits that keep a metric's compiled query small; not in the LLD, chosen for v1. */
export const METRIC_LIMITS = { maxFilters: 10, maxFilterValues: 100, maxValueLength: 255 } as const;

const filterValueSchema = z.string().min(1).max(METRIC_LIMITS.maxValueLength);

/** FR-MET-03: equality and "in list" on string values; `eq` carries exactly one value. */
export const metricFilterSchema = z.discriminatedUnion('op', [
  z.strictObject({
    property: propertyNameSchema,
    op: z.literal('eq'),
    values: z.tuple([filterValueSchema]),
  }),
  z.strictObject({
    property: propertyNameSchema,
    op: z.literal('in'),
    values: z.array(filterValueSchema).min(1).max(METRIC_LIMITS.maxFilterValues),
  }),
]);

/** The parts a new version may change (BR-20). */
const definitionFields = {
  aggregation: z.enum(AGGREGATIONS),
  property: propertyNameSchema.nullable().optional(),
  filters: z.array(metricFilterSchema).max(METRIC_LIMITS.maxFilters).optional(),
};

interface DefinitionInput {
  aggregation: (typeof AGGREGATIONS)[number];
  property?: string | null | undefined;
  filters?: z.output<typeof metricFilterSchema>[] | undefined;
}

/** FR-MET-02 and the LLD 1 CHECK: a property exactly when the aggregation is not count. */
function checkProperty(value: DefinitionInput, ctx: z.RefinementCtx): void {
  const hasProperty = value.property !== undefined && value.property !== null;
  if (value.aggregation === 'count' && hasProperty) {
    ctx.addIssue({ code: 'custom', path: ['property'], message: 'count takes no property' });
  }
  if (value.aggregation !== 'count' && !hasProperty) {
    ctx.addIssue({
      code: 'custom',
      path: ['property'],
      message: `${value.aggregation} needs the property it applies to (FR-MET-02)`,
    });
  }
}

function normalize(value: DefinitionInput) {
  return {
    aggregation: value.aggregation,
    property: value.property ?? null,
    filters: (value.filters ?? []).map((f) => ({
      property: f.property,
      op: f.op,
      values: [...f.values],
    })),
  };
}

export const metricDefinitionSchema = z
  .strictObject(definitionFields)
  .superRefine(checkProperty)
  .transform(normalize);

export const createMetricSchema = z
  .strictObject({
    code: metricCodeSchema,
    name: z.string().trim().min(1).max(200),
    ...definitionFields,
  })
  .superRefine(checkProperty)
  .transform((value) => ({ code: value.code, name: value.name, ...normalize(value) }));

export type MetricDefinitionRequest = z.output<typeof metricDefinitionSchema>;
export type CreateMetricRequest = z.output<typeof createMetricSchema>;

/** Cursor pagination (LLD 6 §1): `?limit=50&cursor=…`, at most 200. */
export const PAGE_LIMITS = { default: 50, max: 200 } as const;

import { describe, expect, it } from 'vitest';

import {
  compileAggregate,
  compileBreakdown,
  compileBreakdownRest,
  compileDaily,
  compileEventLookup,
  compilePreviewAggregate,
  compilePreviewSample,
  compileRejectionLookup,
  InvalidMetricDefinitionError,
} from '../src/index.ts';
import type { Aggregation, CompiledQuery, MetricDefinition, UsageScope } from '../src/index.ts';

const HOSTILE = "x') OR 1=1 --";

function scope(aggregation: Aggregation, metric: Partial<MetricDefinition> = {}): UsageScope {
  return {
    tenantId: '0193b7a0-0000-7000-8000-00000000000a',
    customerId: '0193b7a0-0000-7000-8000-00000000000c',
    metric: {
      code: HOSTILE,
      aggregation,
      property: aggregation === 'count' ? null : HOSTILE,
      filters: [
        { property: HOSTILE, op: 'eq', values: [HOSTILE] },
        { property: HOSTILE, op: 'in', values: [HOSTILE, 'b'] },
      ],
      ...metric,
    },
    fromMs: Date.UTC(2026, 10, 12),
    toMs: Date.UTC(2026, 11, 12),
  };
}

const AGGREGATIONS: Aggregation[] = ['count', 'sum', 'max', 'unique_count'];

function everyQuery(): [string, CompiledQuery][] {
  return AGGREGATIONS.flatMap((aggregation): [string, CompiledQuery][] => [
    [`aggregate ${aggregation}`, compileAggregate(scope(aggregation))],
    [`daily ${aggregation}`, compileDaily(scope(aggregation))],
    [`breakdown ${aggregation}`, compileBreakdown(scope(aggregation), HOSTILE)],
    [`rest ${aggregation}`, compileBreakdownRest(scope(aggregation), HOSTILE, [HOSTILE])],
    [`preview ${aggregation}`, compilePreviewAggregate(scope(aggregation))],
    [`preview sample ${aggregation}`, compilePreviewSample(scope(aggregation))],
  ]).concat([
    ['rejection lookup', compileRejectionLookup('0193b7a0-0000-7000-8000-00000000000a', HOSTILE)],
    [
      'event lookup',
      compileEventLookup({
        tenantId: '0193b7a0-0000-7000-8000-00000000000a',
        customerId: '0193b7a0-0000-7000-8000-00000000000c',
        timestampMs: Date.UTC(2026, 11, 1),
        transactionId: HOSTILE,
      }),
    ],
  ]);
}

describe('usage query builder (LLD 2 §4, ADR-009)', () => {
  it.each(everyQuery())('%s is scoped to the tenant and binds every input', (_, compiled) => {
    expect(compiled.query).toMatch(/WHERE tenant_id\s+= \{tenantId:UUID\}/);
    expect(compiled.params.tenantId).toBe('0193b7a0-0000-7000-8000-00000000000a');
    expect(compiled.query).not.toContain(HOSTILE);
    expect(compiled.query).not.toContain('1=1');
  });

  it.each(everyQuery().filter(([name]) => name !== 'rejection lookup'))(
    '%s reads events FINAL with per-partition merging',
    (_, compiled) => {
      expect(compiled.query).toContain('FROM events FINAL');
      expect(compiled.query).toMatch(/SETTINGS do_not_merge_across_partitions_select_final = 1$/);
    },
  );

  it('compiles filters to bound parameters (LLD 2 §4.2)', () => {
    const { query, params } = compileAggregate(scope('count'));
    expect(query).toContain(
      'AND JSONExtractString(properties, {f0_prop:String}) = {f0_value:String}',
    );
    expect(query).toContain(
      'AND JSONExtractString(properties, {f1_prop:String}) IN {f1_values:Array(String)}',
    );
    expect(params).toMatchObject({
      f0_prop: HOSTILE,
      f0_value: HOSTILE,
      f1_prop: HOSTILE,
      f1_values: [HOSTILE, 'b'],
    });
  });

  it('uses a half-open range [from, to) (BR-40)', () => {
    const { query, params } = compileAggregate(scope('count'));
    expect(query).toContain("timestamp  >= {from:DateTime64(3, 'UTC')}");
    expect(query).toContain("timestamp  <  {to:DateTime64(3, 'UTC')}");
    expect(params).toMatchObject({
      from: '2026-11-12 00:00:00.000',
      to: '2026-12-12 00:00:00.000',
    });
  });

  it('refuses a property on count and a missing property elsewhere (FR-MET-02)', () => {
    expect(() => compileAggregate(scope('count', { property: 'tokens' }))).toThrow(
      InvalidMetricDefinitionError,
    );
    expect(() => compileAggregate(scope('sum', { property: null }))).toThrow(
      InvalidMetricDefinitionError,
    );
  });

  it('refuses an eq filter without exactly one value', () => {
    expect(() =>
      compileAggregate(
        scope('count', { filters: [{ property: 'model', op: 'eq', values: ['a', 'b'] }] }),
      ),
    ).toThrow(InvalidMetricDefinitionError);
  });

  it('refuses an empty or reversed range', () => {
    const empty = { ...scope('count'), toMs: Date.UTC(2026, 10, 12) };
    expect(() => compileAggregate(empty)).toThrow(InvalidMetricDefinitionError);
  });

  it('previews across all customers and keeps filters out of the sample WHERE clause', () => {
    const aggregate = compilePreviewAggregate(scope('sum'));
    expect(aggregate.query).not.toContain('customer_id');
    expect(aggregate.query).toContain('AND JSONExtractString(properties, {f0_prop:String})');
    expect(aggregate.settings).toEqual({ max_execution_time: 10 });
    const sample = compilePreviewSample(scope('sum'));
    expect(sample.query).not.toContain('customer_id');
    expect(sample.query).not.toMatch(/AND JSONExtractString/);
    expect(sample.query).toContain('toBool((JSONExtractString(properties, {f0_prop:String})');
  });
});

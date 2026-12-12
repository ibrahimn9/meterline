import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startApi } from './support.ts';
import type { ApiHarness, Tenant } from './support.ts';

let api: ApiHarness;
let a: Tenant;
let b: Tenant;

// The seed gives every tenant metric 'tokens' v1 and plan 'pro'.
beforeAll(async () => {
  api = await startApi();
  a = await api.tenant('ACME');
  b = await api.tenant('GLOBEX');
  for (const tenant of [a, b]) {
    const res = await post('/v1/metrics', tenant.adminKey, {
      code: 'api_calls',
      name: 'API calls',
      aggregation: 'count',
    });
    expect(res.statusCode).toBe(201);
  }
});
afterAll(async () => {
  await api.close();
});

function post(url: string, token: string, body: unknown, headers: Record<string, string> = {}) {
  return api.request('POST', url, { token, body, headers });
}

interface ChargeBody {
  id: string;
  position: number;
  metric_code: string;
  metric_version: number;
  model: string;
  free_units: string;
  config: unknown;
}
interface VersionBody {
  id: string;
  version: number;
  base_fee: string;
  charges: ChargeBody[];
}
interface PlanBody {
  id: string;
  code: string;
  name: string;
  currency: string;
  interval: string;
  current_version: VersionBody;
  versions: VersionBody[];
}
interface ProblemBody {
  code: string;
  errors?: { pointer: string; message: string }[];
}

/** LLD 6 §3, with tokens instead of llm_tokens. */
const growth = {
  code: 'growth',
  name: 'Growth',
  currency: 'EUR',
  base_fee: '49.00',
  charges: [
    {
      metric_code: 'tokens',
      model: 'graduated',
      free_units: '100000',
      config: {
        tiers: [
          { up_to: '1000000', unit_price: '0.000004' },
          { up_to: '10000000', unit_price: '0.000003', flat_fee: '2.5' },
          { up_to: null, unit_price: '0.000002' },
        ],
      },
    },
    {
      metric_code: 'api_calls',
      model: 'package',
      config: { package_size: '1000', package_price: '1.20' },
    },
  ],
};

describe('POST /v1/plans (FR-PLN-01..05, LLD 6 §3)', () => {
  it('creates version 1 with its charges in order, prices as decimal strings', async () => {
    const res = await post('/v1/plans', a.adminKey, growth);
    expect(res.statusCode).toBe(201);
    const plan = res.json<PlanBody>();
    expect(plan).toMatchObject({
      code: 'growth',
      name: 'Growth',
      currency: 'EUR',
      interval: 'monthly',
      current_version: { version: 1, base_fee: '49.00' },
    });
    expect(plan.current_version.charges).toEqual([
      {
        id: expect.any(String) as unknown,
        position: 0,
        metric_code: 'tokens',
        metric_version: 1,
        model: 'graduated',
        free_units: '100000',
        config: {
          tiers: [
            { up_to: '1000000', unit_price: '0.000004' },
            { up_to: '10000000', unit_price: '0.000003', flat_fee: '2.50' },
            { up_to: null, unit_price: '0.000002' },
          ],
        },
      },
      {
        id: expect.any(String) as unknown,
        position: 1,
        metric_code: 'api_calls',
        metric_version: 1,
        model: 'package',
        free_units: '0',
        config: { package_size: '1000', package_price: '1.20' },
      },
    ]);
  });

  it('stores the domain shape, canonical, and audits the creation (FR-AUD-01)', async () => {
    const { rows } = await api.t.admin.query<{ config: unknown }>(
      `SELECT c.config FROM charges c JOIN plan_versions pv ON pv.id = c.plan_version_id
       JOIN plans p ON p.id = pv.plan_id
       WHERE p.tenant_id = $1 AND p.code = 'growth' ORDER BY c.position`,
      [a.tenantId],
    );
    expect(rows[1]?.config).toEqual({ packageSize: '1000', packagePrice: '1.2' });
    const { rows: audit } = await api.t.admin.query<{
      actor_type: string;
      action: string;
      target_type: string;
      before: unknown;
      after: { version: number };
      request_id: string;
    }>(
      `SELECT actor_type, action, target_type, before, after, request_id FROM audit_log
       WHERE tenant_id = $1 AND action = 'plan.created'`,
      [a.tenantId],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_type: 'api_key', target_type: 'plan', before: null });
    expect(audit[0]?.after.version).toBe(1);
    expect(audit[0]?.request_id).toMatch(/^req_/);
  });

  it('refuses a second plan with the same code with 409', async () => {
    const res = await post('/v1/plans', a.adminKey, growth);
    expect(res.statusCode).toBe(409);
    expect(res.json<ProblemBody>().code).toBe('already_exists');
  });

  it('accepts a plan with no charges and no base fee', async () => {
    const res = await post('/v1/plans', a.adminKey, { code: 'free', name: 'Free' });
    expect(res.statusCode).toBe(201);
    expect(res.json<PlanBody>().current_version).toMatchObject({ base_fee: '0.00', charges: [] });
  });

  it('refuses malformed charges with 400 and pointers', async () => {
    const res = await post('/v1/plans', a.adminKey, {
      code: 'bad',
      name: 'Bad',
      currency: 'USD',
      charges: [
        { metric_code: 'tokens', model: 'per_unit', config: { unit_price: 0.000002 } },
        { metric_code: 'tokens', model: 'per_unit', config: { unit_price: '0.0000000000001' } },
        { metric_code: 'api_calls', model: 'volume', config: { amount: '1' } },
      ],
    });
    expect(res.statusCode).toBe(400);
    const pointers = res.json<ProblemBody>().errors?.map((e) => e.pointer);
    expect(pointers).toEqual(
      expect.arrayContaining([
        '/currency',
        '/charges/0/config/unit_price',
        '/charges/1/config/unit_price',
        '/charges/2/config/tiers',
      ]),
    );
  });

  it('refuses the same metric twice in one version with 400', async () => {
    const res = await post('/v1/plans', a.adminKey, {
      code: 'twice',
      name: 'Twice',
      charges: [
        { metric_code: 'tokens', model: 'per_unit', config: { unit_price: '1' } },
        { metric_code: 'tokens', model: 'flat', config: { amount: '1' } },
      ],
    });
    expect(res.statusCode).toBe(400);
    expect(res.json<ProblemBody>().errors?.[0]?.pointer).toBe('/charges/1/metric_code');
  });

  it('refuses tiers that break LLD 4 §2.1 with 422 invalid_charge_config', async () => {
    const res = await post('/v1/plans', a.adminKey, {
      code: 'tiers',
      name: 'Tiers',
      charges: [
        {
          metric_code: 'tokens',
          model: 'graduated',
          config: {
            tiers: [
              { up_to: '100', unit_price: '1' },
              { up_to: '100', unit_price: '1' },
              { up_to: '200', unit_price: '1' },
            ],
          },
        },
        {
          metric_code: 'api_calls',
          model: 'package',
          config: { package_size: '0', package_price: '1' },
        },
      ],
    });
    expect(res.statusCode).toBe(422);
    const body = res.json<ProblemBody>();
    expect(body.code).toBe('invalid_charge_config');
    expect(body.errors?.map((e) => e.pointer)).toEqual([
      '/charges/0/config/tiers/1/up_to',
      '/charges/0/config/tiers/2/up_to',
      '/charges/1/config/package_size',
    ]);
    const saved = await api.request('GET', '/v1/plans/tiers', { token: a.adminKey });
    expect(saved.statusCode).toBe(404);
  });

  it('refuses an unknown metric or version with 422 and creates nothing', async () => {
    for (const charge of [
      { metric_code: 'nothing', model: 'flat', config: { amount: '1' } },
      { metric_code: 'tokens', metric_version: 9, model: 'flat', config: { amount: '1' } },
    ]) {
      const res = await post('/v1/plans', a.adminKey, {
        code: 'ghost',
        name: 'Ghost',
        charges: [charge],
      });
      expect(res.statusCode).toBe(422);
      expect(res.json<ProblemBody>()).toMatchObject({
        code: 'unknown_metric',
        errors: [{ pointer: '/charges/0/metric_code' }],
      });
    }
    expect((await api.request('GET', '/v1/plans/ghost', { token: a.adminKey })).statusCode).toBe(
      404,
    );
  });

  it("isolation: tenant B cannot price tenant A's metric (FR-TEN-07)", async () => {
    await post('/v1/metrics', a.adminKey, { code: 'only_a', name: 'Only A', aggregation: 'count' });
    const res = await post('/v1/plans', b.adminKey, {
      code: 'steal',
      name: 'Steal',
      charges: [{ metric_code: 'only_a', model: 'flat', config: { amount: '1' } }],
    });
    expect(res.statusCode).toBe(422);
  });

  it('replays the same Idempotency-Key and body without a second plan or audit entry', async () => {
    const key = randomUUID();
    const body = { code: 'idem', name: 'Idem' };
    const first = await post('/v1/plans', a.adminKey, body, { 'idempotency-key': key });
    const second = await post('/v1/plans', a.adminKey, body, { 'idempotency-key': key });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body).toBe(first.body);
    const { rows } = await api.t.admin.query(
      `SELECT 1 FROM audit_log WHERE tenant_id = $1 AND target_id = $2`,
      [a.tenantId, first.json<PlanBody>().id],
    );
    expect(rows).toHaveLength(1);
  });
});

describe('POST /v1/plans/{code}/versions (FR-PLN-06)', () => {
  it('adds version 2 and keeps version 1 unchanged, with before/after in the audit log', async () => {
    const res = await post('/v1/plans/growth/versions', a.adminKey, {
      base_fee: '59',
      charges: [{ metric_code: 'tokens', model: 'per_unit', config: { unit_price: '0.0000025' } }],
    });
    expect(res.statusCode).toBe(201);
    const plan = res.json<PlanBody>();
    expect(plan.versions.map((v) => v.version)).toEqual([1, 2]);
    expect(plan.versions[0]?.base_fee).toBe('49.00');
    expect(plan.versions[0]?.charges).toHaveLength(2);
    expect(plan.current_version).toMatchObject({ version: 2, base_fee: '59.00' });
    expect(plan.current_version.charges[0]?.config).toEqual({ unit_price: '0.0000025' });

    const { rows } = await api.t.admin.query<{
      before: { version: number };
      after: { version: number };
    }>(
      `SELECT before, after FROM audit_log WHERE tenant_id = $1 AND action = 'plan.version_created'`,
      [a.tenantId],
    );
    expect(rows.map((r) => [r.before.version, r.after.version])).toEqual([[1, 2]]);
  });

  it('pins a charge to the metric version current when the plan version is made', async () => {
    await post('/v1/metrics/tokens/versions', a.adminKey, {
      aggregation: 'max',
      property: 'tokens',
    });
    const res = await post('/v1/plans/growth/versions', a.adminKey, {
      charges: [
        { metric_code: 'tokens', model: 'flat', config: { amount: '1' } },
        { metric_code: 'api_calls', model: 'flat', config: { amount: '1' } },
      ],
    });
    const plan = res.json<PlanBody>();
    expect(plan.current_version.charges.map((c) => c.metric_version)).toEqual([2, 1]);
    // Version 1's charge still points at metric version 1 (BR-20).
    expect(plan.versions[0]?.charges[0]?.metric_version).toBe(1);
  });

  it('answers 404 for an unknown plan, including tenant A on tenant B-only plans', async () => {
    await post('/v1/plans', b.adminKey, { code: 'only_b', name: 'Only B' });
    for (const code of ['nothing', 'only_b']) {
      const res = await post(`/v1/plans/${code}/versions`, a.adminKey, { base_fee: '1' });
      expect(res.statusCode, code).toBe(404);
    }
  });

  it('refuses unknown fields such as a new name with 400', async () => {
    const res = await post('/v1/plans/growth/versions', a.adminKey, { name: 'Renamed' });
    expect(res.statusCode).toBe(400);
  });
});

describe('GET /v1/plans and /v1/plans/{code}', () => {
  it('reads one plan with its history', async () => {
    const res = await api.request('GET', '/v1/plans/growth', { token: a.adminKey });
    expect(res.statusCode).toBe(200);
    expect(res.json<PlanBody>().versions.map((v) => v.version)).toEqual([1, 2, 3]);
  });

  it('lists by code with a cursor', async () => {
    const first = await api.request('GET', '/v1/plans?limit=2', { token: a.adminKey });
    const page = first.json<{ data: PlanBody[]; next_cursor: string | null }>();
    expect(page.data.map((p) => p.code)).toEqual(['free', 'growth']);
    expect(page.next_cursor).not.toBeNull();
    const next = await api.request('GET', `/v1/plans?limit=2&cursor=${page.next_cursor ?? ''}`, {
      token: a.adminKey,
    });
    expect(next.json<{ data: PlanBody[] }>().data.map((p) => p.code)).toEqual(['idem', 'pro']);
  });

  it("isolation: tenant B's list and reads never show tenant A's plans (FR-TEN-07)", async () => {
    const list = await api.request('GET', '/v1/plans', { token: b.adminKey });
    expect(list.json<{ data: PlanBody[] }>().data.map((p) => p.code)).toEqual(['only_b', 'pro']);
    const read = await api.request('GET', '/v1/plans/growth', { token: b.adminKey });
    expect(read.statusCode).toBe(404);
  });
});

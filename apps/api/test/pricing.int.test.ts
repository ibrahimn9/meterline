import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startApi } from './support.ts';
import type { ApiHarness, Tenant } from './support.ts';

let api: ApiHarness;
let a: Tenant;

beforeAll(async () => {
  api = await startApi();
  a = await api.tenant('ACME');
});
afterAll(async () => {
  await api.close();
});

function preview(body: unknown, token = a.adminKey) {
  return api.request('POST', '/v1/pricing/preview', { token, body });
}

const llmTokens = {
  metric_code: 'llm_tokens',
  model: 'graduated',
  free_units: '100000',
  quantity: '21450000',
  config: {
    tiers: [
      { up_to: '1000000', unit_price: '0.000004' },
      { up_to: '10000000', unit_price: '0.000003' },
      { up_to: null, unit_price: '0.000002' },
    ],
  },
};

interface PreviewBody {
  charges: {
    position: number;
    metric_code: string | null;
    billable_quantity: string;
    amount_exact: string;
    amount_cents: number;
    amount: string;
    breakdown: { from: string; to: string | null; units: string; subtotal: string }[];
  }[];
  base_fee_cents: number;
  base_fee: string;
  total_cents: number;
  total: string;
  curve: { charge: number; points: { quantity: string; amount_cents: number }[] } | null;
}

describe('POST /v1/pricing/preview (FR-PLN-07, blueprint S5)', () => {
  it('prices the blueprint example: €53.70 + €49.00 base fee = €102.70', async () => {
    const res = await preview({ base_fee: '49.00', charges: [llmTokens] });
    expect(res.statusCode).toBe(200);
    const body = res.json<PreviewBody>();
    expect(body.charges[0]).toMatchObject({
      position: 0,
      metric_code: 'llm_tokens',
      billable_quantity: '21350000',
      amount_exact: '53.7',
      amount_cents: 5370,
      amount: '53.70',
    });
    expect(body.charges[0]?.breakdown.map((r) => [r.from, r.to, r.units, r.subtotal])).toEqual([
      ['0', '1000000', '1000000', '4'],
      ['1000000', '10000000', '9000000', '27'],
      ['10000000', null, '11350000', '22.7'],
    ]);
    expect(body).toMatchObject({
      base_fee_cents: 4900,
      base_fee: '49.00',
      total_cents: 10270,
      total: '102.70',
      curve: null,
    });
  });

  it('rounds each line once, half to even (BR-03)', async () => {
    const res = await preview({
      charges: [
        { model: 'per_unit', quantity: '1', config: { unit_price: '0.125' } },
        { model: 'per_unit', quantity: '1', config: { unit_price: '0.135' } },
      ],
    });
    const body = res.json<PreviewBody>();
    expect(body.charges.map((c) => c.amount_cents)).toEqual([12, 14]);
    expect(body.total).toBe('0.26');
  });

  it("returns one charge's price curve from 0 to max", async () => {
    const res = await preview({
      charges: [llmTokens],
      curve: { charge: 0, max: '30000000', points: 4 },
    });
    expect(res.json<PreviewBody>().curve).toEqual({
      charge: 0,
      points: [
        { quantity: '0', amount_cents: 0, amount: '0.00' },
        { quantity: '10000000', amount_cents: 3070, amount: '30.70' },
        { quantity: '20000000', amount_cents: 5080, amount: '50.80' },
        { quantity: '30000000', amount_cents: 7080, amount: '70.80' },
      ],
    });
  });

  it('writes very large cents as exact JSON integers', async () => {
    const res = await preview({
      charges: [
        { model: 'per_unit', quantity: '99999999999999999999', config: { unit_price: '1000' } },
      ],
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('"amount_cents":9999999999999999999900000');
  });

  it('refuses a broken config with 422 and the pointer the editor shows inline', async () => {
    const res = await preview({
      charges: [
        {
          model: 'volume',
          quantity: '1',
          config: {
            tiers: [
              { up_to: '10', unit_price: '1' },
              { up_to: '5', unit_price: '1' },
              { up_to: null, unit_price: '1' },
            ],
          },
        },
      ],
    });
    expect(res.statusCode).toBe(422);
    expect(res.json<{ code: string; errors: { pointer: string }[] }>()).toMatchObject({
      code: 'invalid_charge_config',
      errors: [{ pointer: '/charges/0/config/tiers/1/up_to' }],
    });
  });

  it('refuses malformed input with 400', async () => {
    const bodies = [
      { charges: [] },
      { charges: [{ model: 'flat', config: { amount: '1' } }] },
      { charges: [{ ...llmTokens, quantity: '-1' }] },
      { charges: [llmTokens], curve: { charge: 1, max: '10', points: 5 } },
      { charges: [llmTokens], curve: { charge: 0, max: '10', points: 101 } },
    ];
    for (const body of bodies) {
      expect((await preview(body)).statusCode, JSON.stringify(body)).toBe(400);
    }
  });

  it('needs an admin key (LLD 6 §1)', async () => {
    expect((await api.request('POST', '/v1/pricing/preview', { body: {} })).statusCode).toBe(401);
  });
});

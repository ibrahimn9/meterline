/** The public API as the load-test tools use it: sign-up, keys, catalog, subscriptions. */
import { randomUUID } from 'node:crypto';

import { API_URL } from './dev-stack.ts';

export interface Workspace {
  tenantId: string;
  adminKey: string;
  ingestKey: string;
}

/** The parsed body is the caller's to narrow: these tools trust the API they test. */
export async function call(
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: unknown },
): Promise<{ status: number; body: unknown; headers: Headers }> {
  const method = init.method ?? 'GET';
  const response = await fetch(`${API_URL}${path}`, {
    method,
    headers: {
      ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(method === 'POST' ? { 'Idempotency-Key': randomUUID() } : {}),
      ...init.headers,
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const text = await response.text();
  if (response.status >= 400)
    throw new Error(`${method} ${path}: ${String(response.status)} ${text}`);
  return {
    status: response.status,
    body: text === '' ? null : (JSON.parse(text) as unknown),
    headers: response.headers,
  };
}

/**
 * Invoice prefixes are unique across tenants and 2–8 of A–Z0–9 (LLD 1, tenants): a random suffix
 * lets every run sign up afresh.
 */
function uniquePrefix(base: string): string {
  const room = 8 - base.length;
  if (room < 2) throw new Error(`invoice prefix base ${base} leaves no room for a suffix`);
  const suffix = randomUUID().replaceAll('-', '').slice(0, room).toUpperCase();
  return `${base}${suffix}`;
}

/** Sign up, then make one admin and one ingest key with the session (keys are session-only). */
export async function workspace(name: string, prefix: string): Promise<Workspace> {
  const run = Date.now().toString(36);
  const signup = await call('/v1/auth/signup', {
    method: 'POST',
    body: {
      company_name: `${name} ${run}`,
      email: `loadtest-${prefix.toLowerCase()}-${run}@example.test`,
      password: `load-test-${randomUUID()}`,
      invoice_prefix: uniquePrefix(prefix),
    },
  });
  const signed = signup.body as { tenant: { id: string }; csrf_token: string };
  const cookie = (signup.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  const session = { Cookie: cookie, 'X-CSRF-Token': signed.csrf_token };
  const key = async (scope: 'admin' | 'ingest') =>
    (
      (
        await call('/v1/api-keys', {
          method: 'POST',
          headers: session,
          body: { name: `loadtest ${scope}`, scope },
        })
      ).body as { key: string }
    ).key;
  return {
    tenantId: signed.tenant.id,
    adminKey: await key('admin'),
    ingestKey: await key('ingest'),
  };
}

/** Two metrics and the `load` plan pricing both. */
export async function createPlan(ws: Workspace): Promise<void> {
  const admin = { Authorization: `Bearer ${ws.adminKey}` };
  await call('/v1/metrics', {
    method: 'POST',
    headers: admin,
    body: { code: 'api_calls', name: 'API calls', aggregation: 'count' },
  });
  await call('/v1/metrics', {
    method: 'POST',
    headers: admin,
    body: { code: 'tokens', name: 'Tokens', aggregation: 'sum', property: 'tokens' },
  });
  await call('/v1/plans', {
    method: 'POST',
    headers: admin,
    body: {
      code: 'load',
      name: 'Load',
      currency: 'EUR',
      base_fee: '29.00',
      charges: [
        { metric_code: 'api_calls', model: 'per_unit', config: { unit_price: '0.0005' } },
        {
          metric_code: 'tokens',
          model: 'graduated',
          free_units: '100000',
          config: {
            tiers: [
              { up_to: '1000000', unit_price: '0.000004' },
              { up_to: null, unit_price: '0.000002' },
            ],
          },
        },
      ],
    },
  });
}

/** Subscribe a customer to the `load` plan, starting now. */
export async function subscribe(ws: Workspace, customerId: string): Promise<void> {
  await call('/v1/subscriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${ws.adminKey}` },
    body: { customer: customerId, plan_code: 'load' },
  });
}

/** The plan, then `n` subscribed customers, paced under 50 req/s. */
export async function catalog(
  ws: Workspace,
  n: number,
): Promise<{ id: string; externalId: string }[]> {
  const admin = { Authorization: `Bearer ${ws.adminKey}` };
  await createPlan(ws);
  const customers: { id: string; externalId: string }[] = [];
  for (let i = 0; i < n; i += 1) {
    const externalId = `load-${String(i).padStart(4, '0')}`;
    const created = await call('/v1/customers', {
      method: 'POST',
      headers: admin,
      body: { external_id: externalId, name: `Load customer ${String(i)}` },
    });
    const { id } = created.body as { id: string };
    await subscribe(ws, id);
    customers.push({ id, externalId });
    // Two requests per customer: about 40 req/s, under the 50 req/s management limit.
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return customers;
}

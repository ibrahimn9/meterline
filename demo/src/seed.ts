/**
 * Seeds the demo workspace on a fresh demo stack (demo/README.md), then bills it from September
 * 2026 to now:
 *
 *   node --env-file=infra/compose/.env demo/src/seed.ts
 *
 * What is real: the catalog, customers and subscriptions go through the API, and every period is
 * closed, priced, numbered and charged by the worker's own functions, run in time order on a
 * simulated clock. What is simulated: usage is loaded straight into ClickHouse (as the load tests
 * do), Stripe is the tests' in-memory fake, and webhook receivers are a function that answers.
 * Rows the database stamps with now() are moved to the simulated time by the operator.
 */
import { randomBytes, randomUUID } from 'node:crypto';

import { createClickHouseClient } from '@meterline/clickhouse';
import { createDb, insertTopUp, lockWallet } from '@meterline/db';
import { firstPeriod } from '@meterline/domain';
import { connectOffsetReader } from '@meterline/log';
import { createLogger } from '@meterline/observability';
import { createFakeStripe, TEST_CARDS } from '@meterline/stripe/testing';
import { createSecretBox } from '@meterline/webhooks';
import type { WebhookClient } from '@meterline/webhooks';
import pg from 'pg';

import { closePeriod } from '../../apps/worker/src/close-period.ts';
import { deliverWebhook } from '../../apps/worker/src/deliver-webhook.ts';
import { chargeInvoice } from '../../apps/worker/src/payments.ts';
import { API_URL, log, need, operatorUrl, saveState } from './env.ts';
import { CUSTOMERS, METRICS, PLANS, WORKSPACE } from './scenario.ts';
import type { DemoCustomer, MetricCode } from './scenario.ts';

const DAY = 86_400_000;
const realNow = Date.now();
/** Everything the database stamped after this instant was written by the seed. */
const seedStart = new Date(realNow - 1000);
const CATALOG_AT = Date.parse('2026-08-28T09:00:00Z');

/** Deterministic noise, so two runs of the seed give the same usage (mulberry32). */
function noise(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

async function call(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ body: unknown; headers: Headers }> {
  const response = await fetch(`${API_URL}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      'Idempotency-Key': randomUUID(),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${String(response.status)} ${text}`);
  return { body: text === '' ? null : (JSON.parse(text) as unknown), headers: response.headers };
}

const operator = new pg.Client({ connectionString: operatorUrl() });
await operator.connect();
const ch = createClickHouseClient({
  url: need('CLICKHOUSE_URL'),
  username: need('CLICKHOUSE_USER'),
  password: need('CLICKHOUSE_PASSWORD'),
  database: need('CLICKHOUSE_DB'),
});

// --- Workspace, catalog, customers and subscriptions, through the API ---------------------------

const password = `demo-${randomBytes(12).toString('base64url')}`;
const signup = await call(
  'POST',
  '/v1/auth/signup',
  {},
  {
    company_name: WORKSPACE.name,
    email: WORKSPACE.email,
    password,
    invoice_prefix: WORKSPACE.invoicePrefix,
  },
);
const signed = signup.body as { tenant: { id: string }; csrf_token: string };
const tenantId = signed.tenant.id;
const session = {
  Cookie: (signup.headers.get('set-cookie') ?? '').split(';')[0] ?? '',
  'X-CSRF-Token': signed.csrf_token,
};
const key = async (name: string, scope: 'admin' | 'ingest') =>
  ((await call('POST', '/v1/api-keys', session, { name, scope })).body as { key: string }).key;
const ingestKey = await key('Production ingest', 'ingest');
const adminKey = await key('Billing automation', 'admin');
const admin = { Authorization: `Bearer ${adminKey}` };
const post = async (path: string, body: unknown) => (await call('POST', path, admin, body)).body;

for (const metric of METRICS) await post('/v1/metrics', metric);
for (const plan of PLANS) await post('/v1/plans', plan);
for (const [path, types] of [
  ['billing', ['invoice.finalized', 'invoice.paid', 'invoice.payment_failed']],
  ['crm-sync', ['invoice.payment_failed', 'subscription.terminated']],
] as const) {
  await post('/v1/webhook-endpoints', {
    url: `https://example.com/halden/${path}`,
    event_types: types,
  });
}

const ids: Record<string, string> = {};
const subscriptionIds = new Map<string, string>();
for (const c of CUSTOMERS) {
  const made = (await post('/v1/customers', {
    external_id: c.externalId,
    name: c.name,
    email: c.email,
    billing_address: { line1: '1 Example Street', city: c.city, country: c.country },
  })) as { id: string };
  ids[c.externalId] = made.id;
  const sub = (await post('/v1/subscriptions', { customer: made.id, plan_code: c.plan })) as {
    id: string;
  };
  subscriptionIds.set(c.externalId, sub.id);
}
const idOf = (c: DemoCustomer): string => {
  const id = ids[c.externalId];
  if (id === undefined) throw new Error(`no id for ${c.externalId}`);
  return id;
};
log(`workspace ${tenantId}: ${String(CUSTOMERS.length)} customers`);

// --- Back to the simulated past -----------------------------------------------------------------

const stamped = (
  await operator.query<{ table_name: string }>(
    `SELECT c.table_name FROM information_schema.columns c
       JOIN information_schema.columns t USING (table_schema, table_name)
       JOIN information_schema.tables b USING (table_schema, table_name)
      WHERE c.table_schema = 'public' AND c.column_name = 'created_at' AND t.column_name = 'tenant_id'
        AND b.table_type = 'BASE TABLE'
        AND c.table_name NOT IN ('sessions', 'idempotency_keys')`,
  )
).rows.map((r) => r.table_name);

/** Moves what the database stamped with now() since the last step to the simulated instant. */
async function stamp(at: number): Promise<void> {
  for (const table of stamped) {
    await operator.query(
      `UPDATE ${pg.escapeIdentifier(table)} SET created_at = $2 WHERE tenant_id = $1 AND created_at >= $3`,
      [tenantId, new Date(at), seedStart],
    );
  }
}

await stamp(CATALOG_AT);
await operator.query('UPDATE tenants SET created_at = $2 WHERE id = $1', [
  tenantId,
  new Date(CATALOG_AT),
]);
const CARDS: Record<DemoCustomer['card'], string | null> = {
  ok: TEST_CARDS.visa,
  recovers: TEST_CARDS.declined,
  declined: TEST_CARDS.declined,
  none: null,
};
for (const c of CUSTOMERS) {
  const start = Date.parse(`${c.start}T00:00:00Z`);
  const { anchorDay, period } = firstPeriod(start);
  await operator.query(
    `UPDATE customers SET created_at = $2, updated_at = $2, stripe_customer_id = $3, default_payment_method = $4
      WHERE id = $1`,
    [idOf(c), new Date(start), `cus_demo_${c.externalId.slice(4)}`, CARDS[c.card]],
  );
  await operator.query(
    `UPDATE subscriptions SET started_at = $2, created_at = $2, anchor_day = $3,
            current_period_start = $2, current_period_end = $4 WHERE id = $1`,
    [subscriptionIds.get(c.externalId), new Date(start), anchorDay, new Date(period.end)],
  );
  for (const [type, target] of [
    ['customer', idOf(c)],
    ['subscription', subscriptionIds.get(c.externalId)],
  ]) {
    await operator.query(
      'UPDATE audit_log SET created_at = $3 WHERE tenant_id = $1 AND target_type = $4 AND target_id = $2',
      [tenantId, target, new Date(start), type],
    );
  }
}

// --- Usage --------------------------------------------------------------------------------------

/** Properties and id prefix per metric; h is a per-event hash, so every run gives the same data. */
const SHAPES: Record<MetricCode, { prefix: string; properties: string }> = {
  llm_tokens: {
    prefix: 'gen_',
    properties: `concat('{"tokens":', toString(toUInt32({size:Float64} * (0.35 + (h % 1300) / 1000))), ',"model":"', if(h % 5 = 0, 'halden-large', 'halden-small'), '","region":"', if(h % 3 = 0, 'eu-north', 'eu-west'), '"}')`,
  },
  api_requests: {
    prefix: 'req_',
    properties: `concat('{"endpoint":"', ['/v1/generate','/v1/embed','/v1/transcribe','/v1/search'][1 + h % 4], '","status":200}')`,
  },
  audio_seconds: {
    prefix: 'aud_',
    properties: `concat('{"seconds":', toString(20 + h % 900), '.', toString(1 + h % 9), ',"language":"', ['en','fr','de','es'][1 + h % 4], '"}')`,
  },
  active_seats: {
    prefix: 'seat_',
    properties: `concat('{"user_id":"user_', leftPad(toString(h % {seats:UInt32}), 3, '0'), '"}')`,
  },
  storage_gb: {
    prefix: 'vol_',
    properties: `concat('{"gb":', toString(round({size:Float64} * (1 + day_index * 0.006) + (h % 40) / 10, 1)), '}')`,
  },
};

async function load(
  c: DemoCustomer,
  code: MetricCode,
  days: { day: number; n: number }[],
  size: number,
  options: { salt?: string; receivedAt?: number } = {},
): Promise<void> {
  const shape = SHAPES[code];
  await ch.command({
    query: `INSERT INTO events
        (tenant_id, customer_id, code, timestamp, transaction_id, properties, received_at, source_partition, source_offset)
      SELECT {tenant:UUID}, {customer:UUID}, {code:String}, ts, concat('${shape.prefix}', lower(hex(h)), lower(hex(toUInt32(i)))),
             ${shape.properties},
             if({received:Int64} = 0, addMilliseconds(ts, 90 + h % 700), fromUnixTimestamp64Milli({received:Int64} + toInt64(h % 60000))),
             0, i
        FROM (
          SELECT day.1 AS day_start, day.3 AS day_index, i,
                 cityHash64({external:String}, {code:String}, {salt:String}, day.1, i) AS h,
                 -- Three quarters of the traffic falls in working hours.
                 if(h % 4 > 0, 7 + intDiv(h, 4) % 11, intDiv(h, 4) % 24) AS hour,
                 fromUnixTimestamp64Milli(toInt64(day.1) + hour * 3600000 + intDiv(h, 97) % 3600000) AS ts
            FROM (
              SELECT day, arrayJoin(range(day.2)) AS i
                FROM (SELECT arrayJoin(arrayZip({days:Array(UInt64)}, {counts:Array(UInt32)}, arrayEnumerate({days:Array(UInt64)}))) AS day)
            )
        )
       WHERE ts >= fromUnixTimestamp64Milli({from:Int64}) AND ts < fromUnixTimestamp64Milli({to:Int64})`,
    query_params: {
      tenant: tenantId,
      customer: idOf(c),
      external: c.externalId,
      code,
      salt: options.salt ?? '',
      size,
      seats: Math.max(c.seats, 1),
      days: days.map((d) => d.day),
      counts: days.map((d) => d.n),
      received: options.receivedAt ?? 0,
      from: Date.parse(`${c.start}T00:00:00Z`),
      to: realNow,
    },
  });
}

/** Usage events per token event, by metric; null where the plan does not price the metric. */
const RATIOS: Record<DemoCustomer['plan'], Partial<Record<MetricCode, number>>> = {
  starter: { api_requests: 1.6 },
  growth: { api_requests: 2.4, audio_seconds: 0.25 },
  scale: { api_requests: 2.8, audio_seconds: 0.3 },
};

for (const [index, c] of CUSTOMERS.entries()) {
  const random = noise(1000 + index);
  const start = Date.parse(`${c.start}T00:00:00Z`);
  const days: { day: number; n: number }[] = [];
  for (let day = start; day < realNow; day += DAY) {
    const weekday = new Date(day).getUTCDay();
    const weekend = weekday === 0 || weekday === 6 ? 0.42 : 1;
    const growth = (1 + c.growth) ** ((day - start) / (30 * DAY));
    days.push({ day, n: Math.round(c.perDay * growth * weekend * (0.88 + random() * 0.26)) });
  }
  const scaled = (ratio: number) => days.map((d) => ({ day: d.day, n: Math.round(d.n * ratio) }));
  await load(c, 'llm_tokens', days, c.tokensPerEvent);
  for (const [code, ratio] of Object.entries(RATIOS[c.plan]) as [MetricCode, number][]) {
    await load(c, code, scaled(ratio), 0);
  }
  if (c.plan !== 'starter') {
    await load(
      c,
      'active_seats',
      days.map((d) => ({ day: d.day, n: Math.ceil(c.seats * 0.8) })),
      0,
    );
  }
  if (c.plan === 'scale') {
    await load(
      c,
      'storage_gb',
      days.map((d) => ({ day: d.day, n: 4 })),
      c.seats * 4.2,
    );
  }
}
const total = await ch.query({
  query: 'SELECT count() AS n FROM events WHERE tenant_id = {tenant:UUID}',
  query_params: { tenant: tenantId },
  format: 'JSONEachRow',
});
const [{ n: eventCount } = { n: '0' }] = await total.json<{ n: string }>();
log(`${eventCount} events loaded`);

// --- Billing, in time order on a simulated clock ------------------------------------------------

let simNow = CATALOG_AT;
const clock = { nowMs: () => simNow };
const logger = createLogger({ service: 'demo', level: 'warn' });
const db = createDb({
  appUrl: need('DATABASE_URL'),
  systemUrl: need('DATABASE_SYSTEM_URL'),
  onIdleClientError: () => undefined,
});
const offsets = await connectOffsetReader({
  brokers: need('REDPANDA_BROKERS'),
  clientId: 'demo-seed',
  logger,
});
const stripe = createFakeStripe();
const jitter = noise(7);
/** `billing` answers 200, with one bad evening; `crm-sync` has been down since 9 December. */
const receivers: WebhookClient = {
  post(url) {
    const durationMs = Math.round(60 + jitter() * 180);
    const down = url.endsWith('crm-sync')
      ? simNow >= Date.parse('2026-12-07T00:00:00Z')
      : simNow >= Date.parse('2026-11-12T00:00:00Z') && simNow < Date.parse('2026-11-12T00:20:00Z');
    return Promise.resolve(
      down
        ? { statusCode: 503, durationMs, snippet: 'upstream unavailable' }
        : { statusCode: 200, durationMs, snippet: 'ok' },
    );
  },
  close: () => undefined,
};
const secretBox = createSecretBox(need('APP_MASTER_KEY'));

interface Step {
  at: number;
  run: () => Promise<void>;
}
const steps: Step[] = [];
const schedule = (at: number, run: Step['run']): void => {
  // What falls after the real now stays in the future, as it would be.
  if (at < realNow) steps.push({ at, run });
};

const queued = new Set<string>();
/** Every delivery the last step wrote gets its first attempt a second later. */
async function scheduleDeliveries(): Promise<void> {
  const { rows } = await operator.query<{ id: string }>(
    `SELECT id FROM webhook_deliveries WHERE tenant_id = $1 AND status = 'pending' ORDER BY id`,
    [tenantId],
  );
  for (const { id } of rows) {
    if (queued.has(id)) continue;
    queued.add(id);
    const attempt = async (): Promise<void> => {
      const outcome = await deliverWebhook(
        { db, clock, logger, webhookClient: receivers, secretBox, random: jitter },
        { tenantId, deliveryId: id },
      );
      if (outcome.kind === 'retrying') schedule(outcome.runAt.getTime(), attempt);
    };
    schedule(simNow + 1000, attempt);
  }
}

function charge(c: DemoCustomer, invoiceId: string, attempt: number): () => Promise<void> {
  return async () => {
    // The customer fixes the card after the first decline.
    if (c.card === 'recovers' && attempt > 1) {
      await operator.query('UPDATE customers SET default_payment_method = $2 WHERE id = $1', [
        idOf(c),
        TEST_CARDS.visa,
      ]);
    }
    stripe.setNow(Math.floor(simNow / 1000));
    const outcome = await chargeInvoice(
      { db, stripe, clock, logger },
      { tenantId, invoiceId, attempt },
    );
    const next =
      outcome.kind === 'no_payment_method'
        ? outcome.nextAttemptAt
        : outcome.kind === 'applied' && outcome.result.kind === 'failed'
          ? outcome.result.nextAttemptAt
          : null;
    if (next !== null) schedule(next.getTime(), charge(c, invoiceId, attempt + 1));
  };
}

let invoices = 0;
function scheduleClose(c: DemoCustomer, periodStart: Date, periodEnd: Date): void {
  // 24 h of grace, then the 10 s the barrier waits, then a few minutes of scheduler delay.
  const at = periodEnd.getTime() + DAY + 70_000 + Math.round(jitter() * 240_000);
  schedule(at, async () => {
    const subscriptionId = subscriptionIds.get(c.externalId) ?? '';
    const outcome = await closePeriod(
      {
        db,
        clickhouse: ch,
        offsets,
        customerCache: { invalidate: () => Promise.resolve() },
        clock,
        logger,
      },
      { tenantId, subscriptionId, periodStart: periodStart.toISOString() },
    );
    if (outcome.kind !== 'closed') {
      throw new Error(`${c.externalId} ${periodStart.toISOString()}: ${JSON.stringify(outcome)}`);
    }
    invoices += 1;
    schedule(simNow + 5000, charge(c, outcome.invoiceId, 1));
    if (c.late === true) {
      // Queued on a device that was offline: received two days after the invoice went out.
      await load(c, 'llm_tokens', [{ day: periodEnd.getTime() - DAY, n: 180 }], c.tokensPerEvent, {
        salt: 'late',
        receivedAt: simNow + 2 * DAY,
      });
    }
    const { rows } = await operator.query<{ start: Date; end: Date }>(
      'SELECT current_period_start AS start, current_period_end AS end FROM subscriptions WHERE id = $1',
      [subscriptionId],
    );
    const next = rows[0];
    if (next !== undefined) scheduleClose(c, next.start, next.end);
  });
}

for (const c of CUSTOMERS) {
  const start = Date.parse(`${c.start}T00:00:00Z`);
  scheduleClose(c, new Date(start), new Date(firstPeriod(start).period.end));
  const { credit } = c;
  if (credit !== undefined) {
    schedule(start + 10 * 3_600_000, () =>
      db.withTenantTx(tenantId, async (tx) => {
        await lockWallet(tx, idOf(c));
        await insertTopUp(tx, tenantId, {
          customerId: idOf(c),
          amountCents: BigInt(credit),
          expiresAt: new Date(start + 365 * DAY),
          reason: 'Annual prepayment',
          at: new Date(simNow),
        });
      }),
    );
  }
}

while (steps.length > 0) {
  steps.sort((a, b) => a.at - b.at);
  const step = steps.shift();
  if (step === undefined) break;
  simNow = step.at;
  await step.run();
  await stamp(simNow);
  await scheduleDeliveries();
}
log(`${String(invoices)} invoices closed by the worker's own code`);

// The steps above did the work of the jobs the code queued: none may run again for real.
await operator.query('DELETE FROM graphile_worker._private_jobs');

// --- Corrections a person made, through the API -------------------------------------------------

const list = (await call('GET', '/v1/invoices?status=paid&limit=100', admin)).body as {
  data: { id: string; number: string; customer: { external_id: string }; total_cents: number }[];
};
const credited = list.data.find((i) => i.customer.external_id === 'cus_fjordline');
if (credited === undefined) throw new Error('no paid invoice to credit');
await post(`/v1/invoices/${credited.id}/credit-notes`, {
  amount_cents: 12_000,
  reason: 'Service credit: transcription outage on 2 December',
});
await operator.query('DELETE FROM graphile_worker._private_jobs');

await saveState({
  email: WORKSPACE.email,
  password,
  tenantId,
  ingestKey,
  adminKey,
  customers: ids,
});
log('done; state in demo/data/state.json');
await offsets.disconnect();
await ch.close();
await db.end();
await operator.end();

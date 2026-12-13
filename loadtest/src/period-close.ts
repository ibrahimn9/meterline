/**
 * Period-close benchmark (tech spec §6.4 `period_close`, NFR-PERF-05: 10,000 subscriptions due at
 * once, all closed in < 5 min) on the dev stack, with the worker, the sink and the API running:
 *
 *   node loadtest/src/period-close.ts [--subscriptions 10000] [--tenants 1] [--events-per-customer 100]
 *
 * Per tenant: sign up, create the `load` plan, insert the customers by SQL (customers made through
 * the API would each queue a Stripe sync), subscribe each one through the API, then load usage
 * straight into ClickHouse inside the period. An operator statement then ends every period 15 s in
 * the past with no grace, so the barrier is read at once (LLD 4 §4.2), and the scheduler is queued
 * by hand instead of waiting for its 5-minute cron. The clock starts when the periods become due
 * and stops when every subscription has a non-draft invoice. A sample of invoices is then checked
 * with the verification endpoint (NFR-COR-03), and every api_calls line against the generator.
 * Writes loadtest/results/period-close-<stamp>.json.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { createClickHouseClient } from '@meterline/clickhouse';

import { call, createPlan, workspace } from './api.ts';
import type { Workspace } from './api.ts';
import { clickhouseConfig, operatorClient } from './dev-stack.ts';

const { values: args } = parseArgs({
  options: {
    subscriptions: { type: 'string', default: '10000' },
    tenants: { type: 'string', default: '1' },
    'events-per-customer': { type: 'string', default: '100' },
    'timeout-min': { type: 'string', default: '30' },
    sample: { type: 'string', default: '50' },
  },
});
const SUBSCRIPTIONS = Number(args.subscriptions);
const TENANTS = Number(args.tenants);
const EVENTS_PER_CUSTOMER = Number(args['events-per-customer']);
const TIMEOUT_MS = Number(args['timeout-min']) * 60_000;
const SAMPLE = Number(args.sample);
if (!Number.isInteger(TENANTS) || TENANTS < 1 || TENANTS > 99) {
  throw new Error('--tenants must be 1 to 99');
}
if (!Number.isInteger(SUBSCRIPTIONS) || SUBSCRIPTIONS % TENANTS !== 0) {
  throw new Error('--subscriptions must be a multiple of --tenants');
}
if (!Number.isInteger(EVENTS_PER_CUSTOMER) || EVENTS_PER_CUSTOMER % 4 !== 0) {
  throw new Error('--events-per-customer must be a multiple of 4');
}
const PER_TENANT = SUBSCRIPTIONS / TENANTS;
/** Requests per second per tenant while subscribing: under the 50 req/s management limit. */
const SUBSCRIBE_RATE = 45;
const SUBSCRIBE_PARALLEL = 8;

const log = (message: string): void => {
  process.stdout.write(`[period-close ${new Date().toISOString().slice(11, 19)}] ${message}\n`);
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Bench extends Workspace {
  customerIds: string[];
}

const operator = operatorClient();
await operator.connect();

async function seedTenant(index: number): Promise<Bench> {
  const ws = await workspace(`Close bench ${String(index)}`, `C${String(index)}`);
  await createPlan(ws);
  const { rows } = await operator.query<{ id: string }>(
    `INSERT INTO customers (tenant_id, external_id, name)
     SELECT $1, 'close-' || lpad(n::text, 5, '0'), 'Close customer ' || n
       FROM generate_series(0, $2 - 1) AS n
     ORDER BY n
     RETURNING id`,
    [ws.tenantId, PER_TENANT],
  );
  const customerIds = rows.map((r) => r.id);
  // Paced: request i starts no earlier than i / SUBSCRIBE_RATE seconds after the first.
  const started = performance.now();
  let next = 0;
  const workers = Array.from({ length: SUBSCRIBE_PARALLEL }, async () => {
    for (let i = next++; i < customerIds.length; i = next++) {
      const wait = started + (i * 1000) / SUBSCRIBE_RATE - performance.now();
      if (wait > 0) await sleep(wait);
      await call('/v1/subscriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ws.adminKey}` },
        body: { customer: customerIds[i], plan_code: 'load' },
      });
      if ((i + 1) % 1000 === 0) log(`tenant ${String(index)}: ${String(i + 1)} subscriptions`);
    }
  });
  await Promise.all(workers);
  return { ...ws, customerIds };
}

log(`seeding ${String(TENANTS)} tenant(s) × ${String(PER_TENANT)} subscriptions`);
const seedStart = performance.now();
const benches = await Promise.all(Array.from({ length: TENANTS }, (_, i) => seedTenant(i)));
const tenantIds = benches.map((b) => b.tenantId);
log(`seeded in ${String(Math.round((performance.now() - seedStart) / 1000))} s`);

// The usage goes after the last period start; the periods then end after the last event.
const latest = await operator.query<{ ms: string }>(
  `SELECT (extract(epoch FROM max(current_period_start)) * 1000)::bigint::text AS ms
     FROM subscriptions WHERE tenant_id = ANY($1::uuid[])`,
  [tenantIds],
);
const fromMs = Number(latest.rows[0]?.ms) + 1000;
const toMs = fromMs + 10_000;

const ch = createClickHouseClient(clickhouseConfig());
/** Customers per INSERT: their ids travel as a query parameter, and HTTP form fields are capped. */
const INSERT_CUSTOMERS = 1000;
for (const bench of benches) {
  for (let first = 0; first < bench.customerIds.length; first += INSERT_CUSTOMERS) {
    const customers = bench.customerIds.slice(first, first + INSERT_CUSTOMERS);
    // Customer by block of EVENTS_PER_CUSTOMER numbers, so each gets the same mix: 1 in 4 is
    // tokens. Numbers run on across chunks, so transaction ids stay unique in the tenant.
    await ch.command({
      query: `INSERT INTO events
                (tenant_id, customer_id, code, timestamp, transaction_id, properties, received_at, source_partition, source_offset)
              SELECT {tenant:UUID},
                     {customers:Array(UUID)}[intDiv(number, {per:UInt64}) - {first:UInt64} + 1],
                     if(number % 4 = 0, 'tokens', 'api_calls'),
                     fromUnixTimestamp64Milli(toInt64({from:Int64} + number % ({to:Int64} - {from:Int64}))),
                     concat('close-', toString(number)),
                     if(number % 4 = 0, concat('{"tokens":', toString(1 + number % 4000), '}'), '{}'),
                     now64(3),
                     0,
                     number
              FROM numbers({offset:UInt64}, {n:UInt64})`,
      query_params: {
        tenant: bench.tenantId,
        customers,
        per: EVENTS_PER_CUSTOMER,
        first,
        from: fromMs,
        to: toMs,
        offset: first * EVENTS_PER_CUSTOMER,
        n: customers.length * EVENTS_PER_CUSTOMER,
      },
    });
  }
}
log(`usage loaded: ${String(SUBSCRIPTIONS * EVENTS_PER_CUSTOMER)} events`);

// The periods must end after the last event and at least 15 s before the trigger.
const endMs = toMs + 1000;
const wait = endMs + 15_000 - Date.now();
if (wait > 0) await sleep(wait);

await operator.query('UPDATE tenants SET grace_hours = 0 WHERE id = ANY($1::uuid[])', [tenantIds]);
await operator.query(
  `UPDATE subscriptions SET current_period_end = to_timestamp($2::double precision / 1000)
    WHERE tenant_id = ANY($1::uuid[]) AND status = 'active'`,
  [tenantIds, endMs],
);
const t0 = performance.now();
const startedAt = new Date().toISOString();
await operator.query(`SELECT graphile_worker.add_job('schedule_period_closes', '{}'::json)`);
log('periods due; scheduler queued');

const timeline: { s: number; closed: number }[] = [];
let closed = 0;
while (closed < SUBSCRIPTIONS) {
  await sleep(2000);
  const elapsedMs = performance.now() - t0;
  const counted = await operator.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM invoices WHERE tenant_id = ANY($1::uuid[]) AND status <> 'draft'`,
    [tenantIds],
  );
  closed = Number(counted.rows[0]?.n);
  timeline.push({ s: Math.round(elapsedMs / 100) / 10, closed });
  if (timeline.length % 15 === 0)
    log(
      `${String(closed)} / ${String(SUBSCRIPTIONS)} closed at ${String(Math.round(elapsedMs / 1000))} s`,
    );
  if (elapsedMs > TIMEOUT_MS) break;
}
// The last poll overstates the duration by up to its 2 s interval: take the last finalization.
const lastFinalized = await operator.query<{ s: string | null }>(
  `SELECT extract(epoch FROM max(finalized_at) - $2::timestamptz)::text AS s
     FROM invoices WHERE tenant_id = ANY($1::uuid[]) AND status <> 'draft'`,
  [tenantIds, startedAt],
);
const durationS = Number(lastFinalized.rows[0]?.s);
log(
  `${String(closed)} / ${String(SUBSCRIPTIONS)} closed; last finalized ${durationS.toFixed(1)} s after the periods became due`,
);

// Every api_calls usage line must bill exactly the generator's count.
const apiCalls = String((EVENTS_PER_CUSTOMER * 3) / 4);
const lineCheck = await operator.query<{ lines: string; wrong: string }>(
  `SELECT count(*)::text AS lines, count(*) FILTER (WHERE l.quantity <> $2::numeric)::text AS wrong
     FROM invoice_lines l
     JOIN metric_versions mv ON mv.id = l.metric_version_id
     JOIN metrics m ON m.id = mv.metric_id
    WHERE l.tenant_id = ANY($1::uuid[]) AND l.kind = 'usage' AND m.code = 'api_calls'`,
  [tenantIds, apiCalls],
);

// NFR-COR-03: re-derive a sample of invoices through the API.
const invoices = await operator.query<{ tenant_id: string; id: string }>(
  `SELECT tenant_id, id FROM invoices WHERE tenant_id = ANY($1::uuid[]) AND status <> 'draft'
    ORDER BY random() LIMIT $2`,
  [tenantIds, SAMPLE],
);
let verified = 0;
const mismatches: string[] = [];
for (const invoice of invoices.rows) {
  const bench = benches.find((b) => b.tenantId === invoice.tenant_id);
  if (!bench) continue;
  const report = await call(`/v1/invoices/${invoice.id}/verification`, {
    headers: { Authorization: `Bearer ${bench.adminKey}` },
  });
  if ((report.body as { matches: boolean }).matches) verified += 1;
  else mismatches.push(invoice.id);
  await sleep(25);
}
log(`verification: ${String(verified)} of ${String(invoices.rows.length)} match`);

const breakdown = await operator.query<{ status: string; n: string }>(
  `SELECT status::text, count(*)::text AS n FROM invoices WHERE tenant_id = ANY($1::uuid[]) GROUP BY status ORDER BY status`,
  [tenantIds],
);
const result = {
  startedAt,
  subscriptions: SUBSCRIPTIONS,
  tenants: TENANTS,
  eventsPerCustomer: EVENTS_PER_CUSTOMER,
  closed,
  durationS,
  withinTimeout: closed === SUBSCRIPTIONS,
  invoicesByStatus: Object.fromEntries(breakdown.rows.map((r) => [r.status, Number(r.n)])),
  apiCallsLines: {
    lines: Number(lineCheck.rows[0]?.lines),
    wrong: Number(lineCheck.rows[0]?.wrong),
    expectedQuantity: apiCalls,
  },
  verification: { sampled: invoices.rows.length, matching: verified, mismatches },
  tenantIds,
  timeline,
};
const results = new URL('../results/', import.meta.url);
await mkdir(results, { recursive: true });
const file = new URL(`period-close-${startedAt.replace(/[-:.]/g, '').slice(0, 15)}Z.json`, results);
await writeFile(file, `${JSON.stringify(result, null, 2)}\n`);
log(`result: ${JSON.stringify({ ...result, timeline: `${String(timeline.length)} points` })}`);
await ch.close();
await operator.end();

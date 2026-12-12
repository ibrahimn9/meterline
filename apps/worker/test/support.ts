import { randomBytes, randomUUID } from 'node:crypto';

import { insertEvents } from '@meterline/clickhouse';
import type { ClickHouseClient } from '@meterline/clickhouse';
import { createTestClickHouse } from '@meterline/clickhouse/testing';
import type { TestClickHouse } from '@meterline/clickhouse/testing';
import { createTestDatabase } from '@meterline/db/testing';
import type { TestDatabase } from '@meterline/db/testing';
import { createLogger } from '@meterline/observability';
import { createFakeStripe } from '@meterline/stripe/testing';
import type { FakeStripe } from '@meterline/stripe/testing';
import { createSecretBox, createWebhookClient } from '@meterline/webhooks';
import type { SecretBox } from '@meterline/webhooks';
import { startProxy, startReceiver } from '@meterline/webhooks/testing';
import type { TestProxy, TestReceiver } from '@meterline/webhooks/testing';

import type { TaskDeps } from '../src/tasks.ts';

// Provided by the db and clickhouse global setups of the integration run.
declare module 'vitest' {
  export interface ProvidedContext {
    pgAdminUrl: string;
    clickhouse: { url: string; username: string; password: string };
  }
}

export interface Harness {
  t: TestDatabase;
  ch: TestClickHouse;
  topic: string;
  /** Moves the controllable clock (tech spec §6.2). */
  setNow(iso: string): void;
  /** End offsets the fake broker reports for the barrier. */
  setEndOffsets(offsets: Record<number, bigint>): void;
  setWatermark(partition: number, offset: bigint): Promise<void>;
  invalidated: string[];
  /** The TLS receiver every webhook reaches, through {@link proxy}. */
  receiver: TestReceiver;
  /** Stands in for smokescreen. */
  proxy: TestProxy;
  secretBox: SecretBox;
  /** The in-memory Stripe every task talks to (ADR-023). */
  stripe: FakeStripe;
  /** The jitter source; 0.5 means no jitter. */
  setRandom(value: number): void;
  deps: TaskDeps;
  close(): Promise<void>;
}

export async function createHarness(): Promise<Harness> {
  const t = await createTestDatabase();
  const ch = await createTestClickHouse();
  const topic = `events.test.${randomUUID()}`;
  let now = 0;
  let endOffsets = new Map<number, bigint>();
  const invalidated: string[] = [];
  const receiver = await startReceiver();
  const proxy = await startProxy();
  const webhookClient = createWebhookClient({
    proxyUrl: proxy.url,
    ca: receiver.cert,
    timeoutMs: 2_000,
  });
  const secretBox = createSecretBox(randomBytes(32).toString('base64'));
  let random = 0.5;
  const stripe = createFakeStripe();
  const deps: TaskDeps = {
    db: t.db,
    clickhouse: ch.client,
    offsets: { endOffsets: () => Promise.resolve(new Map(endOffsets)) },
    customerCache: {
      invalidate: (tenantId, externalId) => {
        invalidated.push(`${tenantId}:${externalId}`);
        return Promise.resolve();
      },
    },
    clock: { nowMs: () => now },
    logger: createLogger({ service: 'worker-test', level: 'silent' }),
    eventsTopic: topic,
    webhookClient,
    secretBox,
    random: () => random,
    stripe,
  };
  return {
    t,
    ch,
    topic,
    setNow(iso) {
      now = Date.parse(iso);
    },
    setEndOffsets(offsets) {
      endOffsets = new Map(Object.entries(offsets).map(([p, o]) => [Number(p), o]));
    },
    async setWatermark(partition, offset) {
      await t.admin.query(
        `INSERT INTO sink_watermarks (topic, partition, committed_offset) VALUES ($1, $2, $3)
         ON CONFLICT (topic, partition) DO UPDATE SET committed_offset = EXCLUDED.committed_offset`,
        [topic, partition, offset.toString()],
      );
    },
    invalidated,
    receiver,
    proxy,
    secretBox,
    stripe,
    setRandom(value) {
      random = value;
    },
    deps,
    async close() {
      webhookClient.close();
      await proxy.close();
      await receiver.close();
      await ch.drop();
      await t.drop();
    },
  };
}

export interface Billing {
  tenantId: string;
  customerId: string;
  subscriptionId: string;
  chargeId: string;
}

async function one(t: TestDatabase, sql: string, values: unknown[]): Promise<string> {
  const { rows } = await t.admin.query<{ id: string }>(sql, values);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`no id from ${sql}`);
  return id;
}

/**
 * A tenant (grace 24 h) with customer `external`, metric tokens = sum(tokens), plan "Pro" with a
 * base fee of 30 and one per-unit charge of 0.5 above 10 free units, and an active subscription
 * that started at `startedAt` (first period partial up to the next anchor).
 */
export async function seedBilling(
  t: TestDatabase,
  prefix: string,
  options: { startedAt: string; anchorDay: number; firstPeriodEnd: string },
): Promise<Billing> {
  const tenantId = await one(
    t,
    `INSERT INTO tenants (name, invoice_prefix) VALUES ($1, $1) RETURNING id`,
    [prefix],
  );
  const customerId = await one(
    t,
    `INSERT INTO customers (tenant_id, external_id, name) VALUES ($1, 'acme-prod', 'Acme') RETURNING id`,
    [tenantId],
  );
  const metricId = await one(
    t,
    `INSERT INTO metrics (tenant_id, code, name) VALUES ($1, 'tokens', 'LLM tokens') RETURNING id`,
    [tenantId],
  );
  const metricVersionId = await one(
    t,
    `INSERT INTO metric_versions (tenant_id, metric_id, version, aggregation, property)
     VALUES ($1, $2, 1, 'sum', 'tokens') RETURNING id`,
    [tenantId, metricId],
  );
  const planId = await one(
    t,
    `INSERT INTO plans (tenant_id, code, name) VALUES ($1, 'pro', 'Pro') RETURNING id`,
    [tenantId],
  );
  const planVersionId = await one(
    t,
    `INSERT INTO plan_versions (tenant_id, plan_id, version, base_fee) VALUES ($1, $2, 1, '30')
     RETURNING id`,
    [tenantId, planId],
  );
  const chargeId = await one(
    t,
    `INSERT INTO charges (tenant_id, plan_version_id, metric_version_id, model, config, free_units,
                          position)
     VALUES ($1, $2, $3, 'per_unit', '{"unitPrice":"0.5"}', '10', 1) RETURNING id`,
    [tenantId, planVersionId, metricVersionId],
  );
  const subscriptionId = await one(
    t,
    `INSERT INTO subscriptions (tenant_id, customer_id, plan_version_id, status, started_at,
                                anchor_day, current_period_start, current_period_end)
     VALUES ($1, $2, $3, 'active', $4, $5, $4, $6) RETURNING id`,
    [
      tenantId,
      customerId,
      planVersionId,
      options.startedAt,
      options.anchorDay,
      options.firstPeriodEnd,
    ],
  );
  return { tenantId, customerId, subscriptionId, chargeId };
}

let periods = 0;

/** A finalized invoice of `billing` for the next unused month since 2020-02, total `cents`. */
export async function finalizedInvoice(
  h: Harness,
  billing: Billing,
  cents: number,
  creditedCents = 0,
): Promise<string> {
  periods += 1;
  const start = new Date(Date.UTC(2020, periods, 1)).toISOString();
  const { rows } = await h.t.admin.query<{ id: string }>(
    `INSERT INTO invoices (tenant_id, customer_id, subscription_id, number, period_start,
                           period_end, subtotal_cents, total_cents, plan_version_id)
     SELECT $1, $2, $3, $4, $5::timestamptz, $5::timestamptz + interval '1 month', $6, $6,
            plan_version_id
       FROM subscriptions WHERE id = $3
     RETURNING id`,
    [
      billing.tenantId,
      billing.customerId,
      billing.subscriptionId,
      `T-${String(periods).padStart(6, '0')}`,
      start,
      cents,
    ],
  );
  const id = rows[0]?.id ?? '';
  await h.t.admin.query(
    `INSERT INTO invoice_lines (tenant_id, invoice_id, position, kind, description, charge_id,
                                quantity, amount_exact, amount_cents)
     VALUES ($1, $2, 1, 'usage', 'Tokens', $3, '1', $4::numeric / 100, $4)`,
    [billing.tenantId, id, billing.chargeId, cents],
  );
  await h.t.admin.query(
    `UPDATE invoices SET status = 'finalized', finalized_at = now(), credited_cents = $2
      WHERE id = $1`,
    [id, creditedCents],
  );
  return id;
}

/** Gives the customer a Stripe customer and `card` as its default payment method. */
export async function giveCard(h: Harness, billing: Billing, card: string | null): Promise<void> {
  const { id } = await h.stripe.createCustomer({
    name: null,
    email: null,
    metadata: { meterline_customer_id: billing.customerId, tenant_id: billing.tenantId },
    idempotencyKey: `ml-cus-${billing.customerId}`,
  });
  await h.t.admin.query(
    `UPDATE customers SET stripe_customer_id = $2, default_payment_method = $3 WHERE id = $1`,
    [billing.customerId, id, card],
  );
}

/** Usage events straight into ClickHouse, as the sink stores them. */
export async function usage(
  client: ClickHouseClient,
  billing: Billing,
  rows: { at: string; tokens: number }[],
): Promise<void> {
  await insertEvents(
    client,
    rows.map((r) => ({
      tenantId: billing.tenantId,
      customerId: billing.customerId,
      code: 'tokens',
      timestampMs: Date.parse(r.at),
      transactionId: `evt_${randomUUID()}`,
      properties: JSON.stringify({ tokens: r.tokens }),
      receivedAtMs: Date.parse(r.at),
      sourcePartition: 0,
      sourceOffset: 0n,
    })),
    `worker-test:${randomUUID()}`,
  );
}

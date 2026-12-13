import { randomBytes, randomUUID } from 'node:crypto';

import { createTestClickHouse } from '@meterline/clickhouse/testing';
import type { TestClickHouse } from '@meterline/clickhouse/testing';
import { createTestDatabase, seedTenant } from '@meterline/db/testing';
import type { SeededTenant, TestDatabase } from '@meterline/db/testing';
import { connectOffsetReader, connectProducer } from '@meterline/log';
import type { LogProducer, OffsetReader } from '@meterline/log';
import type { Registry } from '@meterline/observability';
import { brokers, createTopic, silentLogger } from '@meterline/log/testing';
import { connectRedis } from '@meterline/redis';
import { createFakeStripe } from '@meterline/stripe/testing';
import type { FakeStripe } from '@meterline/stripe/testing';
import { createSecretBox } from '@meterline/webhooks';
import type { SecretBox } from '@meterline/webhooks';
import type { Redis } from '@meterline/redis';
import type { INestApplication } from '@nestjs/common';
import type { NodeAdapter } from '@nestjs/platform-node';
import { OPERATIONS, problemResponse } from '@meterline/contracts';
import { expect, inject } from 'vitest';

import { createApiApp } from '../src/app.ts';
import { wireApi } from '../src/wire.ts';

// Provided by the db, clickhouse, log and redis global setups of the integration run.
declare module 'vitest' {
  export interface ProvidedContext {
    pgAdminUrl: string;
    clickhouse: { url: string; username: string; password: string };
    redpanda: { brokers: string };
    redis: { url: string };
  }
}

/** APP_MASTER_KEY of the test api; {@link ApiHarness.secretBox} opens what it sealed. */
const MASTER_KEY = randomBytes(32).toString('base64');

/**
 * DNS without a network for the endpoint URL check (LLD 5 §B.5): `*.internal.example` resolves
 * to a private address, other `.example` hosts to a public one, anything else does not resolve.
 */
function testLookup(host: string): Promise<string[]> {
  if (host.endsWith('.internal.example')) return Promise.resolve(['10.0.0.7']);
  if (host.endsWith('.example')) return Promise.resolve(['93.184.215.14']);
  return Promise.reject(new Error(`ENOTFOUND ${host}`));
}

/** PUBLIC_APP_URL of the test api: Stripe's pages send the customer back here. */
export const PUBLIC_APP_URL = 'https://app.meterline.example';

/** STRIPE_WEBHOOK_SECRET of the test api: tests sign Stripe events with it. */
export const STRIPE_WEBHOOK_SECRET = 'whsec_test_meterline_api';

/** A dashboard user signed in through POST /v1/auth/signup (ADR-024). */
export interface SignedIn {
  tenantId: string;
  userId: string;
  /** `ml_session=…`, for the Cookie header. */
  cookie: string;
  csrf: string;
  /** Headers of a session request; `write` adds the CSRF token. */
  headers(write?: boolean): Record<string, string>;
}

export interface Tenant extends SeededTenant {
  /** An admin key of this tenant (LLD 6 §1). */
  adminKey: string;
}

export interface ApiHarness {
  t: TestDatabase;
  ch: TestClickHouse;
  offsets: OffsetReader;
  producer: LogProducer;
  app: INestApplication;
  /** The events topic of this harness (ADR-019 pending check). */
  topic: string;
  /** The in-memory Stripe the api talks to (ADR-023). */
  stripe: FakeStripe;
  /** The api's metrics registry (NFR-OBS-01). */
  registry: Registry;
  /** Signs up a new tenant through the API and returns its session. */
  signup(company?: string): Promise<SignedIn>;
  /** A seeded tenant with an admin key; `prefix` must be unique per harness. */
  tenant(prefix: string): Promise<Tenant>;
  addKey(tenantId: string, scope: 'admin' | 'ingest', token: string): Promise<void>;
  /** Opens webhook secrets the api sealed. */
  secretBox: SecretBox;
  request(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    options?: { token?: string; body?: unknown; headers?: Record<string, string> },
  ): Promise<InjectedResponse>;
  close(): Promise<void>;
}

type InjectedResponse = Awaited<ReturnType<NodeAdapter['inject']>>;

/**
 * Every response an integration test receives is checked against the OpenAPI registry
 * (NFR-DX-02): a documented status matches its schema, an error matches Problem Details, and
 * any other status fails the test. The document therefore cannot drift from the api.
 */
function conformsToOpenApi(
  method: string,
  url: string,
  status: number,
  contentType: string | string[] | number | undefined,
  body: string,
): void {
  const path = url.split('?')[0] ?? url;
  const operation = OPERATIONS.find(
    (op) =>
      op.service === 'api' &&
      op.method === method.toLowerCase() &&
      new RegExp(`^${op.path.replaceAll(/\{[^}]+\}/g, '[^/]+')}$`).test(path),
  );
  // An undocumented route answers 404/405 through the problem filter; those are checked below.
  if (status >= 400) {
    expect(contentType, `${method} ${url} ${String(status)}`).toBe('application/problem+json');
    const parsed = problemResponse.safeParse(JSON.parse(body));
    expect(parsed.error, `${method} ${url} ${String(status)}`).toBeUndefined();
    return;
  }
  expect(operation, `${method} ${url} is not in the OpenAPI registry`).toBeDefined();
  const response = operation?.responses[status];
  expect(response, `${method} ${url} answered an undocumented ${String(status)}`).toBeDefined();
  if (response?.contentType !== undefined) {
    expect(contentType, `${method} ${url} ${String(status)}`).toBe(response.contentType);
    return;
  }
  const parsed = response?.schema.safeParse(JSON.parse(body));
  expect(
    parsed?.error,
    `${method} ${url} ${String(status)} does not match its schema`,
  ).toBeUndefined();
}

/** The api on its own databases and topic, as main.ts wires it. */
export async function startApi(): Promise<ApiHarness> {
  const cleanups: (() => Promise<unknown>)[] = [];
  const close = async (): Promise<void> => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  };
  try {
    const t = await createTestDatabase();
    cleanups.push(() => t.drop());
    const ch = await createTestClickHouse();
    cleanups.push(() => ch.drop());
    const topic = await createTopic(3);
    const redis: Redis = await connectRedis({ url: inject('redis').url, onError: () => undefined });
    cleanups.push(() => redis.close());
    const offsets = await connectOffsetReader({
      brokers: brokers(),
      clientId: 'api-test',
      logger: silentLogger,
    });
    cleanups.push(() => offsets.disconnect());
    const producer = await connectProducer({
      brokers: brokers(),
      clientId: 'api-test',
      logger: silentLogger,
    });
    cleanups.push(() => producer.disconnect());
    const stripe = createFakeStripe();
    const wired = wireApi({
      db: t.db,
      clickhouse: ch.client,
      redis,
      offsets,
      logger: silentLogger,
      clock: { nowMs: () => Date.now() },
      eventsTopic: topic,
      masterKey: MASTER_KEY,
      lookupHost: testLookup,
      stripe,
      stripeWebhookSecret: STRIPE_WEBHOOK_SECRET,
      publicAppUrl: `${PUBLIC_APP_URL}/`,
    });
    const app = await createApiApp(wired);
    cleanups.push(() => app.close());

    const addKey = async (tenantId: string, scope: 'admin' | 'ingest', token: string) => {
      await t.admin.query(
        `INSERT INTO api_keys (tenant_id, name, scope, display_prefix, key_hash)
         VALUES ($1, $2, $3::api_key_scope, $4, sha256(convert_to($5, 'UTF8')))`,
        [tenantId, scope, scope, token.slice(0, 14), token],
      );
    };
    const adapter = app.getHttpAdapter() as unknown as NodeAdapter;
    return {
      t,
      ch,
      offsets,
      producer,
      app,
      topic,
      stripe,
      registry: wired.registry,
      addKey,
      secretBox: createSecretBox(MASTER_KEY),
      async signup(company = 'Signed Up Ltd') {
        const res = await adapter.inject({
          method: 'POST',
          url: '/v1/auth/signup',
          payload: JSON.stringify({
            company_name: company,
            email: `${randomUUID()}@signup.example`,
            password: 'correct horse battery staple',
          }),
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': `192.0.2.${String(Math.floor(Math.random() * 250))}`,
          },
        });
        if (res.statusCode !== 201) throw new Error(`signup failed: ${res.body}`);
        const body = res.json<{
          tenant: { id: string };
          user: { id: string };
          csrf_token: string;
        }>();
        const setCookie = res.headers['set-cookie'];
        const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)?.split(';')[0] ?? '';
        return {
          tenantId: body.tenant.id,
          userId: body.user.id,
          cookie,
          csrf: body.csrf_token,
          headers: (write = false) => ({
            cookie,
            ...(write ? { 'x-csrf-token': body.csrf_token } : {}),
          }),
        };
      },
      async tenant(prefix) {
        const seeded = await seedTenant(t.admin, prefix);
        // Unique per run: the key cache in the shared Redis outlives the test database.
        const adminKey = `ml_admin_${randomUUID()}`;
        await addKey(seeded.tenantId, 'admin', adminKey);
        return { ...seeded, adminKey };
      },
      async request(method, url, options = {}) {
        const res = await adapter.inject({
          method,
          url,
          ...(options.body === undefined
            ? {}
            : {
                payload:
                  typeof options.body === 'string' ? options.body : JSON.stringify(options.body),
              }),
          headers: {
            ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
            ...(options.token === undefined ? {} : { authorization: `Bearer ${options.token}` }),
            ...options.headers,
          },
        });
        conformsToOpenApi(method, url, res.statusCode, res.headers['content-type'], res.body);
        return res;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

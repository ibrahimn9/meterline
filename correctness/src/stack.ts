/**
 * Throwaway infrastructure for one replay run: PostgreSQL (migrated), ClickHouse (schema applied),
 * Redpanda (production topics) and Redis, all from Testcontainers, plus a seeded tenant.
 */
import { createHash, randomBytes } from 'node:crypto';

import { KafkaJS } from '@confluentinc/kafka-javascript';
import { createClickHouseClient, migrateClickHouse } from '@meterline/clickhouse';
import type { ClickHouseClient } from '@meterline/clickhouse';
import { migrate } from '@meterline/db';
import { TOPICS } from '@meterline/log';
import {
  startClickHouse,
  startPostgres,
  startRedis,
  startRedpanda,
  withLogin,
} from '@meterline/testing';
import type {
  StartedClickHouse,
  StartedPostgres,
  StartedRedis,
  StartedRedpanda,
} from '@meterline/testing';
import pg from 'pg';

const APP_PASSWORD = 'app_replay';
const SYSTEM_PASSWORD = 'system_replay';
const CH_DATABASE = 'meterline';

export interface Stack {
  postgres: StartedPostgres;
  clickhouse: StartedClickHouse;
  redpanda: StartedRedpanda;
  redis: StartedRedis;
  /** Superuser on the run's database: seeding and verification, RLS bypassed. */
  pgAdmin: pg.Client;
  ch: ClickHouseClient;
  appUrl: string;
  chDatabase: string;
  tenantId: string;
  apiKey: string;
  /** external_id → internal customer id. */
  customerIds: Map<string, string>;
  stop(): Promise<void>;
}

async function createTopics(brokers: string): Promise<void> {
  const admin = new KafkaJS.Kafka({}).admin({
    'bootstrap.servers': brokers,
    kafkaJS: { logLevel: KafkaJS.logLevel.NOTHING },
  });
  await admin.connect();
  try {
    // Same partition counts as infra/redpanda/bootstrap-topics.sh.
    await admin.createTopics({
      topics: [
        { topic: TOPICS.eventsRaw, numPartitions: 12 },
        { topic: TOPICS.eventsDlq, numPartitions: 1 },
        { topic: TOPICS.ingestRejections, numPartitions: 3 },
      ],
    });
  } finally {
    await admin.disconnect();
  }
}

export async function startStack(customers: string[]): Promise<Stack> {
  const [postgres, clickhouse, redpanda, redis] = await Promise.all([
    startPostgres(),
    startClickHouse(),
    startRedpanda(),
    startRedis(),
  ]);
  await migrate({
    migrateUrl: postgres.adminUrl,
    appPassword: APP_PASSWORD,
    systemPassword: SYSTEM_PASSWORD,
  });

  const admin = createClickHouseClient({ ...clickhouse, database: 'default' });
  await admin.command({ query: `CREATE DATABASE ${CH_DATABASE}` });
  await admin.close();
  const ch = createClickHouseClient({ ...clickhouse, database: CH_DATABASE });
  await migrateClickHouse(ch);
  await createTopics(redpanda.brokers);

  const pgAdmin = new pg.Client({ connectionString: postgres.adminUrl });
  await pgAdmin.connect();
  const apiKey = `ml_ingest_${randomBytes(24).toString('base64url')}`;
  // Rate limits far above the harness's send rate: this run measures correctness, not 429s.
  const tenant = await pgAdmin.query<{ id: string }>(
    `INSERT INTO tenants (name, invoice_prefix, ingest_rate_per_s, ingest_burst)
     VALUES ('Replay', 'REPLAY', 1000000, 1000000) RETURNING id`,
  );
  const tenantId = tenant.rows[0]?.id;
  if (!tenantId) throw new Error('tenant seed returned no id');
  await pgAdmin.query(
    `INSERT INTO api_keys (tenant_id, name, scope, display_prefix, key_hash)
     VALUES ($1, 'replay', 'ingest', $2, $3)`,
    [tenantId, apiKey.slice(0, 14), createHash('sha256').update(apiKey).digest()],
  );
  const inserted = await pgAdmin.query<{ id: string; external_id: string }>(
    `INSERT INTO customers (tenant_id, external_id, name)
     SELECT $1, ext, ext FROM unnest($2::text[]) AS ext
     RETURNING id, external_id`,
    [tenantId, customers],
  );
  const customerIds = new Map(inserted.rows.map((r) => [r.external_id, r.id]));

  return {
    postgres,
    clickhouse,
    redpanda,
    redis,
    pgAdmin,
    ch,
    appUrl: withLogin(postgres.adminUrl, 'meterline_app', APP_PASSWORD),
    chDatabase: CH_DATABASE,
    tenantId,
    apiKey,
    customerIds,
    async stop() {
      await pgAdmin.end();
      await ch.close();
      await Promise.all([
        postgres.container.stop(),
        clickhouse.container.stop(),
        redpanda.container.stop(),
        redis.container.stop(),
      ]);
    },
  };
}

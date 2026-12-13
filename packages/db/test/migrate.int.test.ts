import { mkdtemp, readdir, copyFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { migrate, MigrationChangedError } from '../src/index.ts';
import { APP_PASSWORD, SYSTEM_PASSWORD } from './passwords.ts';
import { createTestDatabase } from './support.ts';
import type { TestDatabase } from './support.ts';

let t: TestDatabase;

beforeAll(async () => {
  t = await createTestDatabase({ template: false });
});
afterAll(async () => {
  await t.drop();
});

const options = () => ({
  migrateUrl: t.adminUrl,
  appPassword: APP_PASSWORD,
  systemPassword: SYSTEM_PASSWORD,
});

describe('migrate (LLD 1 §5, NFR-MNT-05)', () => {
  it('applies every migration once, then nothing', async () => {
    const first = await migrate(options());
    expect(first.applied).toEqual([
      '0001_foundation.sql',
      '0002_tenancy.sql',
      '0003_customers.sql',
      '0004_catalog.sql',
      '0005_subscriptions.sql',
      '0006_metering.sql',
      '0007_billing.sql',
      '0008_payments.sql',
      '0009_webhooks.sql',
      '0010_audit.sql',
      '0011_tenant_scoped_foreign_keys.sql',
      '0012_api_key_resolver.sql',
      '0013_jobs.sql',
      '0014_job_functions.sql',
      '0015_counter_scopes_and_cancel_job.sql',
      '0016_webhook_outbox.sql',
      '0017_stripe_inbox.sql',
      '0018_dashboard_auth.sql',
      '0019_registry_duplicates_index.sql',
      '0020_usage_thresholds.sql',
      '0021_wallets.sql',
      '0022_plan_change.sql',
    ]);
    expect(await migrate(options())).toEqual({ applied: [], alreadyApplied: 22 });

    const { rows } = await t.admin.query<{ owner: string }>(
      `SELECT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE relname = 'schema_migrations'`,
    );
    expect(rows).toEqual([{ owner: 'meterline_owner' }]);
  });

  it('refuses to run when an applied migration was edited', async () => {
    const source = new URL('../migrations/', import.meta.url);
    const dir = await mkdtemp(join(tmpdir(), 'meterline-migrations-'));
    for (const name of await readdir(source))
      await copyFile(new URL(name, source), join(dir, name));
    await writeFile(join(dir, '0003_customers.sql'), '-- edited\n', { flag: 'a' });

    await expect(
      migrate({ ...options(), migrationsDir: pathToFileURL(`${dir}/`) }),
    ).rejects.toEqual(new MigrationChangedError('0003_customers.sql'));
  });

  it('applies nothing of a failing migration and names it', async () => {
    const source = new URL('../migrations/', import.meta.url);
    const dir = await mkdtemp(join(tmpdir(), 'meterline-migrations-'));
    for (const name of await readdir(source))
      await copyFile(new URL(name, source), join(dir, name));
    await writeFile(
      join(dir, '0011_broken.sql'),
      'CREATE TABLE half_done (id int);\nSELECT 1/0;\n',
    );

    await expect(
      migrate({ ...options(), migrationsDir: pathToFileURL(`${dir}/`) }),
    ).rejects.toThrow('migration 0011_broken.sql failed');
    const { rows } = await t.admin.query(`SELECT to_regclass('half_done') AS t`);
    expect(rows).toEqual([{ t: null }]);
  });
});

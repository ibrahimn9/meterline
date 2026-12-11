import { startPostgres, withDatabase } from '@meterline/testing';
import pg from 'pg';
import type { TestProject } from 'vitest/node';

import { migrate } from '../src/index.ts';
import { APP_PASSWORD, SYSTEM_PASSWORD, TEMPLATE_DB } from './passwords.ts';

declare module 'vitest' {
  export interface ProvidedContext {
    pgAdminUrl: string;
  }
}

/**
 * One PostgreSQL container for the integration run. The schema is migrated once into a template
 * database; every test file clones it (CREATE DATABASE … TEMPLATE), which also keeps cluster-level
 * role changes out of parallel test files.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const postgres = await startPostgres();
  const admin = new pg.Client({ connectionString: postgres.adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${TEMPLATE_DB}`);
  await admin.end();

  await migrate({
    migrateUrl: withDatabase(postgres.adminUrl, TEMPLATE_DB),
    appPassword: APP_PASSWORD,
    systemPassword: SYSTEM_PASSWORD,
  });

  project.provide('pgAdminUrl', postgres.adminUrl);
  return async () => {
    await postgres.container.stop();
  };
}

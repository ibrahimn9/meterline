import { randomUUID } from 'node:crypto';

import { withDatabase, withLogin } from '@meterline/testing';
import pg from 'pg';
import { expect, inject } from 'vitest';

import { createDb } from '../src/index.ts';
import type { Db } from '../src/index.ts';
import { APP_PASSWORD, SYSTEM_PASSWORD, TEMPLATE_DB } from './passwords.ts';

export interface TestDatabase {
  name: string;
  /** Superuser on this database: seeds and inspects rows, bypassing RLS. */
  admin: pg.Client;
  adminUrl: string;
  appUrl: string;
  systemUrl: string;
  db: Db;
  drop(): Promise<void>;
}

async function adminQuery(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: inject('pgAdminUrl') });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/** A migrated database of its own (cloned from the template), with app and system pools. */
export async function createTestDatabase(
  options: { template?: boolean; maxConnections?: number } = {},
): Promise<TestDatabase> {
  const name = `test_${randomUUID().replaceAll('-', '')}`;
  const template = options.template === false ? '' : ` TEMPLATE ${TEMPLATE_DB}`;
  await adminQuery(`CREATE DATABASE ${name}${template}`);

  const adminUrl = withDatabase(inject('pgAdminUrl'), name);
  const appUrl = withLogin(adminUrl, 'meterline_app', APP_PASSWORD);
  const systemUrl = withLogin(adminUrl, 'meterline_system', SYSTEM_PASSWORD);
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  const db = createDb({
    appUrl,
    systemUrl,
    ...(options.maxConnections === undefined ? {} : { maxConnections: options.maxConnections }),
  });

  return {
    name,
    admin,
    adminUrl,
    appUrl,
    systemUrl,
    db,
    async drop() {
      await db.end();
      await admin.end();
      await adminQuery(`DROP DATABASE ${name} WITH (FORCE)`);
    },
  };
}

/** Asserts that `promise` fails with a PostgreSQL error of SQLSTATE `code` and a matching message. */
export async function expectPgError(
  promise: Promise<unknown>,
  code: string,
  message: RegExp,
): Promise<void> {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error, 'expected the statement to fail').toBeInstanceOf(Error);
  expect({ code: (error as { code?: unknown }).code, message: (error as Error).message }).toEqual({
    code,
    message: expect.stringMatching(message) as unknown,
  });
}

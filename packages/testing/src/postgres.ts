import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

import { IMAGES } from './images.ts';

export interface StartedPostgres {
  container: StartedPostgreSqlContainer;
  /** Superuser connection to the `meterline` database. */
  adminUrl: string;
}

/**
 * A throwaway PostgreSQL. Durability settings are off because the data dies with the container;
 * they only make tests faster and do not change query semantics.
 */
export async function startPostgres(): Promise<StartedPostgres> {
  const container = await new PostgreSqlContainer(IMAGES.postgres)
    .withDatabase('meterline')
    .withUsername('postgres')
    .withPassword('postgres_test')
    .withCommand([
      'postgres',
      '-c',
      'fsync=off',
      '-c',
      'synchronous_commit=off',
      '-c',
      'full_page_writes=off',
    ])
    .withTmpFs({ '/var/lib/postgresql': 'rw' })
    .start();
  return { container, adminUrl: container.getConnectionUri() };
}

/** The same server and credentials as `url`, but another database. */
export function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

/** The same server and database as `url`, but another login. */
export function withLogin(url: string, user: string, password: string): string {
  const parsed = new URL(url);
  parsed.username = user;
  parsed.password = password;
  return parsed.toString();
}

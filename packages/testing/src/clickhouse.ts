import { ClickHouseContainer } from '@testcontainers/clickhouse';
import type { StartedClickHouseContainer } from '@testcontainers/clickhouse';

import { IMAGES } from './images.ts';

export interface StartedClickHouse {
  container: StartedClickHouseContainer;
  url: string;
  username: string;
  password: string;
}

const MEMORY_CONFIG = new URL('../../../infra/clickhouse/config.d/memory.xml', import.meta.url);

/** A throwaway ClickHouse with the dev stack's memory settings. */
export async function startClickHouse(): Promise<StartedClickHouse> {
  const username = 'meterline';
  const password = 'clickhouse_test';
  const container = await new ClickHouseContainer(IMAGES.clickhouse)
    .withUsername(username)
    .withPassword(password)
    .withCopyFilesToContainer([
      {
        source: MEMORY_CONFIG.pathname,
        target: '/etc/clickhouse-server/config.d/meterline-memory.xml',
      },
    ])
    .start();
  return {
    container,
    url: `http://${container.getHost()}:${container.getMappedPort(8123)}`,
    username,
    password,
  };
}

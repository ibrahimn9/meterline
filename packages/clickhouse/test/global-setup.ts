import { startClickHouse } from '@meterline/testing';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    clickhouse: { url: string; username: string; password: string };
  }
}

/** One ClickHouse container for the integration run; each test file uses its own database. */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const clickhouse = await startClickHouse();
  project.provide('clickhouse', {
    url: clickhouse.url,
    username: clickhouse.username,
    password: clickhouse.password,
  });
  return async () => {
    await clickhouse.container.stop();
  };
}

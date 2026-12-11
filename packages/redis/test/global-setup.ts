import { startRedis } from '@meterline/testing';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    redis: { url: string };
  }
}

/** One Redis container for the integration run; tests use random tenant ids and key hashes. */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const redis = await startRedis();
  project.provide('redis', { url: redis.url });
  return async () => {
    await redis.container.stop();
  };
}

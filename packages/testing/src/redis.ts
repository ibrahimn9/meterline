import { RedisContainer } from '@testcontainers/redis';
import type { StartedRedisContainer } from '@testcontainers/redis';

import { IMAGES } from './images.ts';

export interface StartedRedis {
  container: StartedRedisContainer;
  url: string;
}

/** A throwaway Redis, same image as the dev stack. */
export async function startRedis(): Promise<StartedRedis> {
  const container = await new RedisContainer(IMAGES.redis).start();
  return { container, url: container.getConnectionUrl() };
}

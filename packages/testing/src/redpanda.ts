import { RedpandaContainer } from '@testcontainers/redpanda';
import type { StartedRedpandaContainer } from '@testcontainers/redpanda';

import { IMAGES } from './images.ts';

export interface StartedRedpanda {
  container: StartedRedpandaContainer;
  /** host:port for the Kafka API. */
  brokers: string;
}

/** A throwaway single-node Redpanda in dev-container mode (fsync off, as in the dev stack). */
export async function startRedpanda(): Promise<StartedRedpanda> {
  const container = await new RedpandaContainer(IMAGES.redpanda).start();
  return { container, brokers: container.getBootstrapServers().replace(/^PLAINTEXT:\/\//, '') };
}

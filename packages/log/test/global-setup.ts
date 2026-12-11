import { startRedpanda } from '@meterline/testing';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    redpanda: { brokers: string };
  }
}

/** One Redpanda container for the integration run; each test uses its own topics and groups. */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const redpanda = await startRedpanda();
  project.provide('redpanda', { brokers: redpanda.brokers });
  return async () => {
    await redpanda.container.stop();
  };
}

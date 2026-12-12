import { fileURLToPath } from 'node:url';

import { GenericContainer, Wait } from 'testcontainers';
import type { StartedTestContainer } from 'testcontainers';

import { IMAGES } from './images.ts';

export interface StartedSmokescreen {
  container: StartedTestContainer;
  /** For SMOKESCREEN_URL. */
  url: string;
}

const CONFIG = fileURLToPath(new URL('../../../infra/smokescreen/config.yaml', import.meta.url));

/** The egress proxy with the dev stack's own config (infra/smokescreen/config.yaml). */
export async function startSmokescreen(): Promise<StartedSmokescreen> {
  const container = await new GenericContainer(IMAGES.smokescreen)
    .withCopyFilesToContainer([{ source: CONFIG, target: '/etc/smokescreen/config.yaml' }])
    .withCommand(['--config-file', '/etc/smokescreen/config.yaml'])
    .withExposedPorts(4750)
    // Distroless: no shell to probe the port from inside, so wait for its own startup line.
    .withWaitStrategy(Wait.forLogMessage('Self-connection detection initialized'))
    .start();
  return {
    container,
    url: `http://${container.getHost()}:${String(container.getMappedPort(4750))}`,
  };
}

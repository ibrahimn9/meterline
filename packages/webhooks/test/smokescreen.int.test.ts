import { startSmokescreen } from '@meterline/testing';
import type { StartedSmokescreen } from '@meterline/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createWebhookClient } from '../src/index.ts';
import type { WebhookClient } from '../src/index.ts';

/**
 * The real egress proxy with infra/smokescreen/config.yaml (LLD 5 §B.5): the client is refused
 * every denied range, whatever the URL says. Public hosts need internet, so they are not tested.
 */
let proxy: StartedSmokescreen;
let client: WebhookClient;

beforeAll(async () => {
  proxy = await startSmokescreen();
  client = createWebhookClient({ proxyUrl: proxy.url, timeoutMs: 5_000 });
});
afterAll(async () => {
  client.close();
  await proxy.container.stop();
});

describe('smokescreen deny list (ADR-008)', () => {
  it.each([
    'https://127.0.0.1/',
    'https://10.1.2.3/',
    'https://172.17.0.1/',
    'https://192.168.1.1/',
    'https://100.64.0.1/',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/',
    'https://[fd00::1]/',
    'https://localhost/',
  ])('refuses %s', async (url) => {
    expect(await client.post(url, '{}', {})).toMatchObject({ error: 'blocked_by_proxy' });
  });
});

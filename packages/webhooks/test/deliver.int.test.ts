import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createWebhookClient } from '../src/index.ts';
import type { WebhookClient } from '../src/index.ts';
import { startProxy, startReceiver } from './testing.ts';
import type { TestProxy, TestReceiver } from './testing.ts';

/** The client against a real CONNECT proxy (standing in for smokescreen) and a TLS receiver. */
let receiver: TestReceiver;
let proxy: TestProxy;
let client: WebhookClient;

beforeAll(async () => {
  receiver = await startReceiver();
  proxy = await startProxy();
  receiver.answer('/redirect', { status: 302, headers: { location: 'https://127.0.0.1/x' } });
  receiver.answer('/gone', { status: 410, body: 'gone' });
  receiver.answer('/busy', { status: 503, headers: { 'retry-after': '120' }, body: 'busy' });
  receiver.answer('/slow', { status: 200, delayMs: 1_000 });
  receiver.answer('/huge', { status: 200, body: 'x'.repeat(200 * 1024) });
  client = createWebhookClient({ proxyUrl: proxy.url, ca: receiver.cert, timeoutMs: 500 });
});

afterAll(async () => {
  client.close();
  await proxy.close();
  await receiver.close();
});

describe('webhook client through the egress proxy (LLD 5 §B.4–B.5)', () => {
  it('tunnels through the proxy and sends the body and headers byte for byte', async () => {
    const body = '{"type":"ping","data":{"note":"é"}}';
    const result = await client.post(receiver.url('/hook'), body, { 'webhook-id': 'msg_1' });
    expect(result).toMatchObject({ statusCode: 200, snippet: 'ok' });
    expect(result.error).toBeUndefined();
    expect(proxy.tunnels.at(-1)).toBe(`receiver.test:${String(receiver.port)}`);
    expect(receiver.received.at(-1)).toMatchObject({ method: 'POST', path: '/hook', body });
    expect(receiver.received.at(-1)?.headers['webhook-id']).toBe('msg_1');
    expect(receiver.received.at(-1)?.headers['content-length']).toBe(
      String(Buffer.byteLength(body)),
    );
  });

  it('reports a host the proxy refuses as blocked_by_proxy, without reaching it', async () => {
    proxy.deny('blocked.test');
    const before = receiver.received.length;
    const result = await client.post(receiver.url('/hook', 'blocked.test'), '{}', {});
    expect(result).toMatchObject({ error: 'blocked_by_proxy' });
    expect(result.statusCode).toBeUndefined();
    expect(receiver.received.length).toBe(before);
  });

  it('does not follow redirects and keeps status, Retry-After and a short snippet', async () => {
    expect(await client.post(receiver.url('/redirect'), '{}', {})).toMatchObject({
      statusCode: 302,
    });
    expect(receiver.received.at(-1)?.path).toBe('/redirect');
    expect(await client.post(receiver.url('/gone'), '{}', {})).toMatchObject({ statusCode: 410 });
    expect(await client.post(receiver.url('/busy'), '{}', {})).toMatchObject({
      statusCode: 503,
      retryAfter: '120',
      snippet: 'busy',
    });
    const huge = await client.post(receiver.url('/huge'), '{}', {});
    expect(huge).toMatchObject({ statusCode: 200, error: 'response_too_large' });
    expect(huge.snippet.length).toBe(1024);
  });

  it('times out, refuses plain http and untrusted certificates', async () => {
    expect(await client.post(receiver.url('/slow'), '{}', {})).toMatchObject({
      error: 'timeout',
    });
    expect(
      await client.post(`http://receiver.test:${String(receiver.port)}/`, '{}', {}),
    ).toMatchObject({ error: 'invalid_url' });
    expect(await client.post('not a url', '{}', {})).toMatchObject({ error: 'invalid_url' });
    const strict = createWebhookClient({ proxyUrl: proxy.url, timeoutMs: 2_000 });
    try {
      expect(await strict.post(receiver.url('/hook'), '{}', {})).toMatchObject({ error: 'tls' });
    } finally {
      strict.close();
    }
    expect(() => createWebhookClient({ proxyUrl: 'socks5://127.0.0.1:1' })).toThrow(TypeError);
  });
});

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createWebhookClient } from '../src/index.ts';
import type { WebhookClient } from '../src/index.ts';

/**
 * The client against a real CONNECT proxy and a real TLS receiver. The proxy stands in for
 * smokescreen: it records every tunnel and refuses hosts on its deny list with 407, as
 * smokescreen does.
 */
interface Received {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

let dir: string;
let cert: string;
let receiver: https.Server;
let proxy: http.Server;
let receiverPort: number;
let proxyUrl: string;
const tunnels: string[] = [];
// CONNECT sockets leave the HTTP server's bookkeeping, so the test closes them itself.
const openSockets = new Set<net.Socket>();
const denied = new Set<string>();
const received: Received[] = [];
let client: WebhookClient;

function listen(server: net.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as net.AddressInfo).port);
    });
  });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'meterline-webhooks-'));
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=receiver.test',
      '-addext',
      'subjectAltName=DNS:receiver.test,IP:127.0.0.1',
      '-keyout',
      join(dir, 'key.pem'),
      '-out',
      join(dir, 'cert.pem'),
    ],
    { stdio: 'ignore' },
  );
  cert = readFileSync(join(dir, 'cert.pem'), 'utf8');

  receiver = https.createServer({ key: readFileSync(join(dir, 'key.pem')), cert }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      received.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      switch (req.url ?? '') {
        case '/redirect':
          res.writeHead(302, { location: 'https://127.0.0.1/elsewhere' }).end();
          return;
        case '/gone':
          res.writeHead(410).end('gone');
          return;
        case '/busy':
          res.writeHead(503, { 'retry-after': '120' }).end('busy');
          return;
        case '/slow':
          setTimeout(() => res.writeHead(200).end(), 1_000);
          return;
        case '/huge':
          res.writeHead(200).end('x'.repeat(200 * 1024));
          return;
        default:
          res.writeHead(200).end('ok');
      }
    });
  });
  receiverPort = await listen(receiver);

  proxy = http.createServer((_req, res) => res.writeHead(405).end());
  proxy.on('connect', (req: http.IncomingMessage, socket: net.Socket) => {
    const target = req.url ?? '';
    tunnels.push(target);
    const [host = '', port = '443'] = target.split(':');
    if (denied.has(host)) {
      socket.end('HTTP/1.1 407 Request Rejected by Proxy\r\nX-Smokescreen-Error: denied\r\n\r\n');
      return;
    }
    openSockets.add(socket);
    const upstream = net.connect(Number(port), '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.pipe(socket).pipe(upstream);
    });
    openSockets.add(upstream);
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  proxyUrl = `http://127.0.0.1:${String(await listen(proxy))}`;
  client = createWebhookClient({ proxyUrl, ca: cert, timeoutMs: 500 });
});

afterAll(async () => {
  client.close();
  for (const socket of openSockets) socket.destroy();
  receiver.closeAllConnections();
  proxy.closeAllConnections();
  await new Promise((r) => receiver.close(r));
  await new Promise((r) => proxy.close(r));
  rmSync(dir, { recursive: true, force: true });
});

const url = (path: string, host = 'receiver.test') =>
  `https://${host}:${String(receiverPort)}${path}`;

describe('webhook client through the egress proxy (LLD 5 §B.4–B.5)', () => {
  it('tunnels through the proxy and sends the body and headers byte for byte', async () => {
    const body = '{"type":"ping","data":{"note":"é"}}';
    const result = await client.post(url('/hook'), body, { 'webhook-id': 'msg_1' });
    expect(result).toMatchObject({ statusCode: 200, snippet: 'ok' });
    expect(result.error).toBeUndefined();
    expect(tunnels.at(-1)).toBe(`receiver.test:${String(receiverPort)}`);
    expect(received.at(-1)).toMatchObject({ method: 'POST', url: '/hook', body });
    expect(received.at(-1)?.headers['webhook-id']).toBe('msg_1');
    expect(received.at(-1)?.headers['content-length']).toBe(String(Buffer.byteLength(body)));
  });

  it('reports a host the proxy refuses as blocked_by_proxy, without reaching it', async () => {
    denied.add('blocked.test');
    const before = received.length;
    const result = await client.post(url('/hook', 'blocked.test'), '{}', {});
    expect(result).toMatchObject({ error: 'blocked_by_proxy' });
    expect(result.statusCode).toBeUndefined();
    expect(received.length).toBe(before);
  });

  it('does not follow redirects and keeps status, Retry-After and a short snippet', async () => {
    expect(await client.post(url('/redirect'), '{}', {})).toMatchObject({ statusCode: 302 });
    expect(received.at(-1)?.url).toBe('/redirect');
    expect(await client.post(url('/gone'), '{}', {})).toMatchObject({ statusCode: 410 });
    expect(await client.post(url('/busy'), '{}', {})).toMatchObject({
      statusCode: 503,
      retryAfter: '120',
      snippet: 'busy',
    });
    const huge = await client.post(url('/huge'), '{}', {});
    expect(huge).toMatchObject({ statusCode: 200, error: 'response_too_large' });
    expect(huge.snippet.length).toBe(1024);
  });

  it('times out, refuses plain http and untrusted certificates', async () => {
    expect(await client.post(url('/slow'), '{}', {})).toMatchObject({ error: 'timeout' });
    expect(
      await client.post(`http://receiver.test:${String(receiverPort)}/`, '{}', {}),
    ).toMatchObject({
      error: 'invalid_url',
    });
    expect(await client.post('not a url', '{}', {})).toMatchObject({ error: 'invalid_url' });
    const strict = createWebhookClient({ proxyUrl, timeoutMs: 2_000 });
    try {
      expect(await strict.post(url('/hook'), '{}', {})).toMatchObject({ error: 'tls' });
    } finally {
      strict.close();
    }
    expect(() => createWebhookClient({ proxyUrl: 'socks5://127.0.0.1:1' })).toThrow(TypeError);
  });
});

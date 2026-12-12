/**
 * Test stand-ins for the egress path: a CONNECT proxy that behaves like smokescreen (records each
 * tunnel, refuses denied hosts with 407) and a TLS receiver with a self-signed certificate whose
 * answers a test scripts per path. Every host is tunnelled to the receiver on 127.0.0.1.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface ReceivedRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export interface ScriptedAnswer {
  status: number;
  headers?: Record<string, string>;
  body?: string;
  delayMs?: number;
}

export interface TestReceiver {
  port: number;
  /** PEM of its self-signed certificate (CN receiver.test, SAN receiver.test and 127.0.0.1). */
  cert: string;
  received: ReceivedRequest[];
  /** Answers for a path, used in order; the last one repeats. Default 200 "ok". */
  answer(path: string, ...answers: ScriptedAnswer[]): void;
  url(path: string, host?: string): string;
  close(): Promise<void>;
}

export interface TestProxy {
  url: string;
  tunnels: string[];
  deny(host: string): void;
  close(): Promise<void>;
}

function listen(server: net.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as net.AddressInfo).port);
    });
  });
}

export async function startReceiver(): Promise<TestReceiver> {
  const dir = mkdtempSync(join(tmpdir(), 'meterline-receiver-'));
  try {
    // prettier-ignore
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
      '-days', '1', '-subj', '/CN=receiver.test',
      '-addext', 'subjectAltName=DNS:receiver.test,IP:127.0.0.1',
      '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'),
    ], { stdio: 'ignore' });
    const cert = readFileSync(join(dir, 'cert.pem'), 'utf8');
    const key = readFileSync(join(dir, 'key.pem'));
    const received: ReceivedRequest[] = [];
    const scripts = new Map<string, ScriptedAnswer[]>();
    const server = https.createServer({ key, cert }, (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const path = req.url ?? '/';
        received.push({
          method: req.method ?? '',
          path,
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        const queue = scripts.get(path) ?? [];
        const next = (queue.length > 1 ? queue.shift() : queue[0]) ?? { status: 200, body: 'ok' };
        const send = () => {
          if (res.destroyed) return;
          res.writeHead(next.status, next.headers ?? {}).end(next.body ?? '');
        };
        if (next.delayMs === undefined) send();
        else setTimeout(send, next.delayMs);
      });
    });
    const port = await listen(server);
    return {
      port,
      cert,
      received,
      answer(path, ...answers) {
        scripts.set(path, answers);
      },
      url: (path, host = 'receiver.test') => `https://${host}:${String(port)}${path}`,
      async close() {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

export async function startProxy(): Promise<TestProxy> {
  const tunnels: string[] = [];
  const denied = new Set<string>();
  // CONNECT sockets leave the HTTP server's bookkeeping, so they are tracked here.
  const sockets = new Set<net.Socket>();
  const server = http.createServer((_req, res) => res.writeHead(405).end());
  server.on('connect', (req: http.IncomingMessage, socket: net.Socket) => {
    const target = req.url ?? '';
    tunnels.push(target);
    const [host = '', port = '443'] = target.split(':');
    if (denied.has(host)) {
      socket.end('HTTP/1.1 407 Request Rejected by Proxy\r\nX-Smokescreen-Error: denied\r\n\r\n');
      return;
    }
    sockets.add(socket);
    const upstream = net.connect(Number(port), '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.pipe(socket).pipe(upstream);
    });
    sockets.add(upstream);
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  const port = await listen(server);
  return {
    url: `http://127.0.0.1:${String(port)}`,
    tunnels,
    deny: (host) => {
      denied.add(host);
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

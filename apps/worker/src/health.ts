import { createServer } from 'node:http';
import type { Server } from 'node:http';

/**
 * Tech spec §5 health endpoints for a process without an HTTP framework: /health/live answers
 * while the process runs, /health/ready asks `ready`.
 */
export function createHealthServer(ready: () => Promise<boolean>): Server {
  return createServer((req, res) => {
    const reply = (status: number) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: status === 200 ? 'ok' : 'unavailable' }));
    };
    if (req.method !== 'GET') {
      res.writeHead(405, { allow: 'GET' }).end();
      return;
    }
    if (req.url === '/health/live') {
      reply(200);
      return;
    }
    if (req.url === '/health/ready') {
      ready().then(
        (ok) => {
          reply(ok ? 200 : 503);
        },
        () => {
          reply(503);
        },
      );
      return;
    }
    res.writeHead(404).end();
  });
}

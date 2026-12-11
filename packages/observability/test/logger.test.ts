import { Writable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { createLogger, REDACTED } from '../src/index.ts';

function capture() {
  const lines: Record<string, unknown>[] = [];
  const destination = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(JSON.parse(chunk.toString()) as Record<string, unknown>);
      done();
    },
  });
  return { lines, destination };
}

describe('createLogger', () => {
  it('writes JSON with service, level label and ISO time', () => {
    const { lines, destination } = capture();
    createLogger({ service: 'ingest', destination }).info({ partition: 3 }, 'started');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      service: 'ingest',
      level: 'info',
      partition: 3,
      msg: 'started',
    });
    expect(lines[0]?.['time']).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('redacts request bodies, credentials and secrets', () => {
    const { lines, destination } = capture();
    const log = createLogger({ service: 'api', destination });
    log.info({
      req: {
        method: 'POST',
        url: '/v1/events/batch',
        body: { events: [{ transaction_id: 't1', properties: { email: 'x@y.z' } }] },
        headers: {
          authorization: 'Bearer ml_ingest_secretvalue',
          cookie: 'sid=abc',
          'x-api-key': 'ml_admin_secretvalue',
          'stripe-signature': 't=1,v1=abc',
          'content-type': 'application/json',
        },
      },
      body: 'raw body',
      apiKey: 'ml_ingest_top',
      endpoint: { url: 'https://example.com/hook', secret: 'whsec_abc' },
      user: { email: 'a@b.c', password: 'hunter2', passwordHash: '$argon2id$...' },
      token: 'session-token',
    });

    const line = JSON.stringify(lines[0]);
    for (const secret of [
      'ml_ingest_secretvalue',
      'sid=abc',
      'ml_admin_secretvalue',
      'v1=abc',
      'x@y.z',
      'raw body',
      'ml_ingest_top',
      'whsec_abc',
      'hunter2',
      'argon2id',
      'session-token',
    ]) {
      expect(line, secret).not.toContain(secret);
    }
    expect(lines[0]).toMatchObject({
      req: {
        method: 'POST',
        url: '/v1/events/batch',
        body: REDACTED,
        headers: { authorization: REDACTED, 'content-type': 'application/json' },
      },
      endpoint: { url: 'https://example.com/hook', secret: REDACTED },
      user: { email: 'a@b.c', password: REDACTED },
    });
  });

  it('respects the level', () => {
    const { lines, destination } = capture();
    const log = createLogger({ service: 'sink', level: 'warn', destination });
    log.info('hidden');
    log.warn('shown');
    expect(lines.map((l) => l['msg'])).toEqual(['shown']);
  });
});

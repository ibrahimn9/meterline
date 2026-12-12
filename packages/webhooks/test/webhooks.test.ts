import { randomBytes } from 'node:crypto';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  createSecretBox,
  endpointUrlProblem,
  generateSecret,
  isBlockedAddress,
  MAX_ATTEMPTS,
  nextAttemptDelayMs,
  parseRetryAfter,
  SCHEDULE_MS,
  secretContext,
  sign,
  verifySignature,
  webhookHeaders,
} from '../src/index.ts';

describe('Standard Webhooks signing (ADR-008)', () => {
  // The reference vector of the Standard Webhooks libraries.
  const vector = {
    secret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
    content: {
      msgId: 'msg_p5jXN8AQM9LWM0D4loKWxJek',
      timestamp: 1614265330,
      body: '{"test": 2432232314}',
    },
    signature: 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
  };

  it('signs the reference vector', () => {
    expect(sign(vector.secret, vector.content)).toBe(vector.signature);
  });

  it('sends one signature per valid secret during a rotation', () => {
    const next = generateSecret();
    const headers = webhookHeaders([next, vector.secret], vector.content);
    expect(headers).toMatchObject({
      'webhook-id': vector.content.msgId,
      'webhook-timestamp': '1614265330',
      'content-type': 'application/json',
      'user-agent': 'Meterline-Webhooks/1',
    });
    expect(headers['webhook-signature']).toBe(`${sign(next, vector.content)} ${vector.signature}`);
    const received = {
      id: vector.content.msgId,
      timestamp: '1614265330',
      signature: headers['webhook-signature'] ?? '',
    };
    // A receiver still on the old secret and one already on the new one both verify.
    expect(verifySignature(vector.secret, received, vector.content.body, 1614265330)).toBe(true);
    expect(verifySignature(next, received, vector.content.body, 1614265330)).toBe(true);
  });

  it('rejects a changed body, another secret and an old timestamp', () => {
    const received = {
      id: vector.content.msgId,
      timestamp: '1614265330',
      signature: vector.signature,
    };
    expect(verifySignature(vector.secret, received, '{"test":2432232314}', 1614265330)).toBe(false);
    expect(verifySignature(generateSecret(), received, vector.content.body, 1614265330)).toBe(
      false,
    );
    expect(verifySignature(vector.secret, received, vector.content.body, 1614265330 + 301)).toBe(
      false,
    );
  });

  it('makes whsec_ secrets of 32 bytes', () => {
    const secret = generateSecret();
    expect(secret).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    expect(() => generateSecret(randomBytes(16))).toThrow(RangeError);
    expect(() => sign('MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', vector.content)).toThrow(TypeError);
    expect(() => webhookHeaders([], vector.content)).toThrow(RangeError);
  });
});

describe('secret box (LLD 1 §3.8)', () => {
  const box = createSecretBox(randomBytes(32).toString('base64'));

  it('round-trips a secret bound to its endpoint', () => {
    const secret = generateSecret();
    const context = secretContext('tenant-a', 'endpoint-1');
    const sealed = box.seal(secret, context);
    expect(sealed.includes(Buffer.from(secret))).toBe(false);
    expect(box.open(sealed, context)).toBe(secret);
  });

  it('refuses another context, a tampered ciphertext and another key', () => {
    const sealed = box.seal(generateSecret(), secretContext('tenant-a', 'endpoint-1'));
    expect(() => box.open(sealed, secretContext('tenant-b', 'endpoint-1'))).toThrow();
    const tampered = Buffer.from(sealed);
    tampered[tampered.length - 1] = (tampered.at(-1) ?? 0) ^ 1;
    expect(() => box.open(tampered, secretContext('tenant-a', 'endpoint-1'))).toThrow();
    const other = createSecretBox(randomBytes(32).toString('base64'));
    expect(() => other.open(sealed, secretContext('tenant-a', 'endpoint-1'))).toThrow();
    expect(() => box.open(Buffer.alloc(10), 'x')).toThrow(RangeError);
    expect(() => createSecretBox(randomBytes(16).toString('base64'))).toThrow(RangeError);
  });
});

describe('retry schedule (LLD 5 §B.4)', () => {
  it('follows the schedule without jitter at random 0.5 and dead-letters after 10', () => {
    const delays = Array.from({ length: MAX_ATTEMPTS }, (_, n) => nextAttemptDelayMs(n, 0.5));
    expect(delays).toEqual([...SCHEDULE_MS]);
    expect(nextAttemptDelayMs(MAX_ATTEMPTS, 0.5)).toBeNull();
  });

  it('stays within ±10% and honours a longer Retry-After only', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 9 }),
        fc.double({ min: 0, max: 0.9999999, noNaN: true }),
        (n, r) => {
          const delay = nextAttemptDelayMs(n, r) ?? -1;
          const base = SCHEDULE_MS[n] ?? 0;
          return delay >= Math.floor(base * 0.9) && delay <= Math.ceil(base * 1.1);
        },
      ),
    );
    expect(nextAttemptDelayMs(1, 0.5, 60_000)).toBe(60_000);
    expect(nextAttemptDelayMs(3, 0.5, 60_000)).toBe(30 * 60_000);
  });

  it('parses Retry-After seconds and dates', () => {
    const now = Date.parse('2026-12-12T00:00:00Z');
    expect(parseRetryAfter('120', now)).toBe(120_000);
    expect(parseRetryAfter('Sat, 12 Dec 2026 00:01:00 GMT', now)).toBe(60_000);
    expect(parseRetryAfter('Fri, 11 Dec 2026 00:00:00 GMT', now)).toBe(0);
    expect(parseRetryAfter('soon', now)).toBeNull();
    expect(parseRetryAfter(undefined, now)).toBeNull();
  });
});

describe('endpoint URL check (LLD 5 §B.5)', () => {
  it('blocks the denied ranges, IPv4-mapped included, and allows public addresses', () => {
    for (const address of [
      '10.1.2.3',
      '172.20.0.1',
      '192.168.1.1',
      '127.0.0.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      'fd00::1',
      'fe80::1',
      '::ffff:10.0.0.1',
      'not-an-ip',
    ]) {
      expect(isBlockedAddress(address), address).toBe(true);
    }
    for (const address of [
      '93.184.215.14',
      '2606:2800:21f:cb07:6820:80da:af6b:8b2c',
      '::ffff:8.8.8.8',
    ]) {
      expect(isBlockedAddress(address), address).toBe(false);
    }
  });

  it('explains why a URL cannot be registered', async () => {
    const dns = (answers: Record<string, string[]>) => (host: string) => {
      const found = answers[host];
      return found === undefined ? Promise.reject(new Error('ENOTFOUND')) : Promise.resolve(found);
    };
    const resolve = dns({
      'hooks.example': ['93.184.215.14'],
      'sneaky.example': ['93.184.215.14', '10.0.0.5'],
      'empty.example': [],
    });
    expect(await endpointUrlProblem('https://hooks.example/meterline', resolve)).toBeNull();
    expect(await endpointUrlProblem('http://hooks.example/', resolve)).toBe('must use https://');
    expect(await endpointUrlProblem('https://u:p@hooks.example/', resolve)).toBe(
      'must not contain credentials',
    );
    expect(await endpointUrlProblem('nope', resolve)).toBe('must be a URL');
    expect(await endpointUrlProblem('https://sneaky.example/', resolve)).toMatch(/private/);
    expect(await endpointUrlProblem('https://127.0.0.1/', resolve)).toMatch(/private/);
    expect(await endpointUrlProblem('https://[::1]/', resolve)).toMatch(/private/);
    expect(await endpointUrlProblem('https://gone.example/', resolve)).toMatch(/does not resolve/);
    expect(await endpointUrlProblem('https://empty.example/', resolve)).toMatch(/does not resolve/);
  });
});

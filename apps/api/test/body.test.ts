import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { parseBody, pointer, readJsonBody } from '../src/http/body.ts';
import { ApiProblem } from '../src/http/problem.ts';

function requestOf(body: string, headers: Record<string, string> = {}): IncomingMessage {
  return Object.assign(Readable.from([Buffer.from(body)]), {
    headers,
  }) as unknown as IncomingMessage;
}

async function problemOf(promise: Promise<unknown>): Promise<ApiProblem> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiProblem) return error;
    throw error;
  }
  throw new Error('expected an ApiProblem');
}

describe('readJsonBody (LLD 6 §1)', () => {
  it('returns the raw bytes and the parsed value', async () => {
    const body = await readJsonBody(requestOf('{"price":"0.000002"}'));
    expect(body.bytes.toString()).toBe('{"price":"0.000002"}');
    expect(body.value).toEqual({ price: '0.000002' });
  });

  it('refuses a body over the limit by Content-Length and by bytes read', async () => {
    const declared = await problemOf(readJsonBody(requestOf('{}', { 'content-length': '11' }), 10));
    expect(declared.code).toBe('payload_too_large');
    const streamed = await problemOf(readJsonBody(requestOf('{"a":"0123456789"}'), 10));
    expect(streamed.code).toBe('payload_too_large');
  });

  it('refuses invalid JSON with 400', async () => {
    const problem = await problemOf(readJsonBody(requestOf('{"a":')));
    expect(problem).toMatchObject({
      code: 'invalid_request',
      detail: 'the body is not valid JSON',
    });
  });
});

describe('parseBody', () => {
  const schema = z.strictObject({
    code: z.string().regex(/^[a-z]+$/),
    tiers: z.array(z.strictObject({ unit_price: z.string() })),
  });

  it('returns the parsed value', () => {
    expect(parseBody(schema, { code: 'pro', tiers: [] })).toEqual({ code: 'pro', tiers: [] });
  });

  it('lists every issue with a JSON pointer; a number where a decimal string is expected is an error', () => {
    let caught: unknown;
    try {
      parseBody(schema, { code: 'PRO', tiers: [{ unit_price: 0.1 }], extra: 1 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApiProblem);
    const pointers = (caught as ApiProblem).errors?.map((e) => e.pointer);
    expect(pointers).toEqual(expect.arrayContaining(['/code', '/tiers/0/unit_price', '']));
  });
});

describe('pointer (RFC 6901)', () => {
  it('escapes ~ and / inside segments', () => {
    expect(pointer(['charges', 0, 'a/b~c'])).toBe('/charges/0/a~1b~0c');
    expect(pointer([])).toBe('');
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError, get, post, qs, request, setCsrfToken } from '../src/lib/api.ts';
import { statusView } from '../src/lib/status.ts';

interface Call {
  path: string;
  init: RequestInit;
}

function stubFetch(status: number, body: string): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
    calls.push({ path, init });
    return Promise.resolve(new Response(body === '' ? null : body, { status }));
  });
  return calls;
}

const headersOf = (call: Call | undefined) => new Headers(call?.init.headers);

afterEach(() => {
  vi.unstubAllGlobals();
  setCsrfToken(null);
});

describe('request', () => {
  it('reads without CSRF or idempotency headers', async () => {
    const calls = stubFetch(200, '{"ok":true}');
    setCsrfToken('csrf-1');
    await expect(get('/v1/customers')).resolves.toEqual({ ok: true });
    const headers = headersOf(calls[0]);
    expect(headers.has('X-CSRF-Token')).toBe(false);
    expect(headers.has('Idempotency-Key')).toBe(false);
    expect(calls[0]?.init.credentials).toBe('same-origin');
  });

  it('sends the CSRF token and a fresh Idempotency-Key on every POST (ADR-024, LLD 6 §1)', async () => {
    const calls = stubFetch(201, '{}');
    setCsrfToken('csrf-1');
    await post('/v1/customers', { external_id: 'a' });
    await post('/v1/customers', { external_id: 'a' });
    const [first, second] = [headersOf(calls[0]), headersOf(calls[1])];
    expect(first.get('X-CSRF-Token')).toBe('csrf-1');
    expect(first.get('Content-Type')).toBe('application/json');
    expect(first.get('Idempotency-Key')).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.get('Idempotency-Key')).not.toBe(second.get('Idempotency-Key'));
    expect(calls[0]?.init.body).toBe('{"external_id":"a"}');
  });

  it('keeps a given Idempotency-Key, for a retried submit', async () => {
    const calls = stubFetch(200, '');
    await request('POST', '/v1/invoices/x/void', { idempotencyKey: 'fixed' });
    expect(headersOf(calls[0]).get('Idempotency-Key')).toBe('fixed');
  });

  it('turns Problem Details into an ApiError with the request id and field errors', async () => {
    stubFetch(
      422,
      JSON.stringify({
        title: 'Invalid request',
        detail: 'external_id is required',
        code: 'invalid_request',
        request_id: 'req_1',
        errors: [{ pointer: '/external_id', message: 'Required' }],
      }),
    );
    const error = await post('/v1/customers', {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    const api = error as ApiError;
    expect([api.status, api.code, api.requestId, api.message]).toEqual([
      422,
      'invalid_request',
      'req_1',
      'external_id is required',
    ]);
    expect(api.fields).toEqual([{ pointer: '/external_id', message: 'Required' }]);
  });

  it('reports a non-JSON error page by its status', async () => {
    stubFetch(502, '<html>Bad gateway</html>');
    const error = (await get('/v1/x').catch((e: unknown) => e)) as ApiError;
    expect([error.status, error.code, error.requestId]).toEqual([502, 'unknown', null]);
    expect(error.message).toBe('Request failed with status 502');
  });
});

describe('qs', () => {
  it('keeps only defined values', () => {
    expect(qs({ q: 'acme corp', status: undefined, cursor: null, limit: 20, empty: '' })).toBe(
      '?q=acme+corp&limit=20',
    );
    expect(qs({ q: undefined })).toBe('');
  });
});

describe('statusView', () => {
  it('pairs every status with an icon and a label, one mapping for all pages', () => {
    expect(statusView('invoice', 'paid')).toEqual({
      label: 'Paid',
      tone: 'success',
      icon: 'circle-check',
    });
    expect(statusView('invoice', 'finalized').tone).toBe('outline');
    expect(statusView('delivery', 'dead_lettered').tone).toBe('danger');
  });
});

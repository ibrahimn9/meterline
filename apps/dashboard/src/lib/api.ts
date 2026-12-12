/**
 * The one way the dashboard talks to the API: same origin (ADR-024), the session cookie sent by
 * the browser, the CSRF token on every write, a fresh Idempotency-Key on every POST (LLD 6 §1),
 * and errors as RFC 9457 Problem Details carrying the request id for the error banner.
 */
import type { Problem } from './types.ts';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | null;
  /** Field errors with JSON pointers into the request body, when the API gives them. */
  readonly fields: readonly { pointer: string; message: string }[];

  constructor(status: number, problem: Partial<Problem> | null) {
    super(problem?.detail ?? problem?.title ?? `Request failed with status ${String(status)}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = problem?.code ?? 'unknown';
    this.requestId = problem?.request_id ?? null;
    this.fields = problem?.errors ?? [];
  }
}

let csrfToken: string | null = null;

/** Set from GET /v1/auth/session and the sign-in responses; cleared on sign-out. */
export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export interface RequestOptions {
  body?: unknown;
  /** Defaults to a new UUID for POST. Pass one to make a retried submit idempotent. */
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export async function request<T>(
  method: Method,
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET') {
    if (csrfToken !== null) headers['X-CSRF-Token'] = csrfToken;
    if (method === 'POST')
      headers['Idempotency-Key'] = options.idempotencyKey ?? crypto.randomUUID();
  }
  const response = await fetch(path, {
    method,
    headers,
    credentials: 'same-origin',
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  const text = await response.text();
  if (!response.ok) {
    let problem: Partial<Problem> | null = null;
    try {
      problem = JSON.parse(text) as Partial<Problem>;
    } catch {
      // A proxy error page, not Problem Details: reported by status alone.
    }
    throw new ApiError(response.status, problem);
  }
  return (text === '' ? null : JSON.parse(text)) as T;
}

export const get = <T>(path: string, signal?: AbortSignal) =>
  request<T>('GET', path, signal === undefined ? {} : { signal });
export const post = <T>(path: string, body?: unknown) =>
  request<T>('POST', path, body === undefined ? {} : { body });
export const patch = <T>(path: string, body: unknown) => request<T>('PATCH', path, { body });
export const del = <T>(path: string) => request<T>('DELETE', path);

/** A query string from the defined values only. */
export function qs(params: Record<string, string | number | null | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined && value !== '') search.set(key, String(value));
  }
  const text = search.toString();
  return text === '' ? '' : `?${text}`;
}

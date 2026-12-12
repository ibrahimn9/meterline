import https from 'node:https';

/**
 * The only way Meterline sends HTTP to a tenant URL (LLD 5 §B.4–B.5): through the egress proxy
 * (smokescreen) by CONNECT, never directly, so the proxy's deny list applies at send time whatever
 * the URL resolves to. No redirects are followed (Node's https never follows them), the attempt
 * times out after 15 s and at most 64 KB of the response is read.
 */
export const DELIVERY_TIMEOUT_MS = 15_000;
export const MAX_RESPONSE_BYTES = 64 * 1024;
export const SNIPPET_BYTES = 1024;

export type DeliveryError =
  'timeout' | 'blocked_by_proxy' | 'tls' | 'connection' | 'invalid_url' | 'response_too_large';

export interface DeliveryResult {
  /** Absent when no HTTP response arrived. */
  statusCode?: number;
  durationMs: number;
  error?: DeliveryError;
  /** The first 1 KB of the response body, for the delivery log. */
  snippet: string;
  retryAfter?: string;
}

export interface WebhookClientOptions {
  /** SMOKESCREEN_URL. Required: there is no direct mode. */
  proxyUrl: string;
  /** Extra trusted CAs; only tests use it, for their self-signed receiver. */
  ca?: string;
  timeoutMs?: number;
}

export interface WebhookClient {
  post(url: string, body: string, headers: Record<string, string>): Promise<DeliveryResult>;
  close(): void;
}

const TLS_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
]);

function classify(error: unknown): DeliveryError {
  const code = (error as { code?: unknown }).code;
  if (code === 'ERR_PROXY_TUNNEL') return 'blocked_by_proxy';
  if (typeof code === 'string' && (TLS_CODES.has(code) || code.startsWith('ERR_SSL'))) {
    return 'tls';
  }
  return 'connection';
}

export function createWebhookClient(options: WebhookClientOptions): WebhookClient {
  const proxy = new URL(options.proxyUrl);
  if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
    throw new TypeError('the egress proxy URL must be http(s)://');
  }
  const agent = new https.Agent({
    proxyEnv: { HTTPS_PROXY: proxy.href },
    keepAlive: false,
    ...(options.ca === undefined ? {} : { ca: options.ca }),
  });
  const timeoutMs = options.timeoutMs ?? DELIVERY_TIMEOUT_MS;

  return {
    post(url, body, headers) {
      const started = performance.now();
      const elapsed = () => Math.round(performance.now() - started);
      let target: URL;
      try {
        target = new URL(url);
      } catch {
        return Promise.resolve({ durationMs: 0, error: 'invalid_url', snippet: '' });
      }
      if (target.protocol !== 'https:') {
        return Promise.resolve({ durationMs: 0, error: 'invalid_url', snippet: '' });
      }
      return new Promise<DeliveryResult>((resolve) => {
        let settled = false;
        const finish = (result: Omit<DeliveryResult, 'durationMs'>) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ ...result, durationMs: elapsed() });
        };
        const request = https.request(
          target,
          {
            method: 'POST',
            agent,
            headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
          },
          (response) => {
            const chunks: Buffer[] = [];
            let size = 0;
            const statusCode = response.statusCode ?? 0;
            const retryAfter = response.headers['retry-after'];
            const done = (error?: DeliveryError) => {
              finish({
                statusCode,
                snippet: Buffer.concat(chunks).subarray(0, SNIPPET_BYTES).toString('utf8'),
                ...(retryAfter === undefined ? {} : { retryAfter }),
                ...(error === undefined ? {} : { error }),
              });
            };
            response.on('data', (chunk: Buffer) => {
              size += chunk.length;
              if (chunks.reduce((n, c) => n + c.length, 0) < SNIPPET_BYTES) chunks.push(chunk);
              if (size > MAX_RESPONSE_BYTES) {
                done('response_too_large');
                response.destroy();
              }
            });
            response.on('end', () => {
              done();
            });
            response.on('error', () => {
              done();
            });
          },
        );
        const timer = setTimeout(() => {
          finish({ error: 'timeout', snippet: '' });
          request.destroy();
        }, timeoutMs);
        request.on('error', (error) => {
          finish({ error: classify(error), snippet: '' });
        });
        request.end(body);
      });
    },
    close() {
      agent.destroy();
    },
  };
}

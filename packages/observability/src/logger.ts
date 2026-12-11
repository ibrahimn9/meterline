import { pino } from 'pino';
import type { DestinationStream, Level, Logger } from 'pino';

export type { Logger };

export const REDACTED = '[redacted]';

/**
 * Paths pino replaces before a line is written (tech spec §3, NFR-SEC-02/07).
 * Request bodies are never logged: on ingest they carry tenant data, elsewhere they may carry
 * secrets. `*.x` matches one level below the root, so secrets nested deeper must not be passed
 * to the logger in the first place.
 */
export const REDACT_PATHS: readonly string[] = [
  'req.body',
  'body',
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'req.headers["stripe-signature"]',
  'req.headers["webhook-signature"]',
  'res.headers["set-cookie"]',
  ...[
    'authorization',
    'cookie',
    'password',
    'passwordHash',
    'apiKey',
    'api_key',
    'secret',
    'secretEnc',
    'token',
    'csrfToken',
  ].flatMap((field) => [field, `*.${field}`]),
];

export interface LoggerOptions {
  service: string;
  level?: Level | 'silent';
  /** Where lines go; stdout when omitted. Tests pass a stream. */
  destination?: DestinationStream;
}

export function createLogger({ service, level = 'info', destination }: LoggerOptions): Logger {
  const options = {
    level,
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: [...REDACT_PATHS], censor: REDACTED },
    formatters: { level: (label: string) => ({ level: label }) },
  };
  return destination ? pino(options, destination) : pino(options);
}

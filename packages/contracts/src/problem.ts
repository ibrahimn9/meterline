/** RFC 9457 Problem Details, the error body of every endpoint (LLD 6 §1). */

const ERROR_TYPE_BASE = 'https://meterline.ibrahimhamdani.dev/docs/errors/';

/**
 * Stable `code` values of the ingest endpoints (LLD 3 §1 status table). LLD 6 fixes the format,
 * not these names.
 */
export const INGEST_ERRORS = {
  invalid_json: { status: 400, title: 'Body is not valid JSON' },
  invalid_request: { status: 400, title: 'Request is malformed' },
  unauthorized: { status: 401, title: 'Missing, invalid or revoked API key' },
  insufficient_scope: { status: 403, title: 'API key cannot send events' },
  payload_too_large: { status: 413, title: 'Request body is too large' },
  rate_limited: { status: 429, title: 'Rate limit exceeded' },
  service_unavailable: { status: 503, title: 'Service temporarily unavailable' },
} as const;

export type IngestErrorCode = keyof typeof INGEST_ERRORS;

export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  detail?: string;
  code: string;
  request_id: string;
  errors?: { pointer: string; message: string }[];
}

export function ingestProblem(
  code: IngestErrorCode,
  requestId: string,
  detail?: string,
): ProblemDetails {
  const { status, title } = INGEST_ERRORS[code];
  return {
    type: `${ERROR_TYPE_BASE}${code}`,
    title,
    status,
    ...(detail === undefined ? {} : { detail }),
    code,
    request_id: requestId,
  };
}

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

/**
 * Stable `code` values of the management API (LLD 6 §1). Domain errors keep their own `code`
 * (tech spec §3) and are answered with 422 through {@link problem}.
 */
export const API_ERRORS = {
  invalid_request: { status: 400, title: 'Request is malformed' },
  invalid_signature: { status: 400, title: 'Stripe-Signature does not verify' },
  unauthorized: { status: 401, title: 'Missing, invalid or revoked API key' },
  invalid_credentials: { status: 401, title: 'Email or password is wrong' },
  insufficient_scope: { status: 403, title: 'API key cannot use the management API' },
  csrf_failed: { status: 403, title: 'X-CSRF-Token is missing or does not match the session' },
  session_required: { status: 403, title: 'Only a dashboard session can do this' },
  not_found: { status: 404, title: 'Not found' },
  method_not_allowed: { status: 405, title: 'Method not allowed' },
  already_exists: { status: 409, title: 'A resource with this code already exists' },
  email_taken: { status: 409, title: 'An account with this email already exists' },
  invoice_prefix_taken: { status: 409, title: 'Another tenant uses this invoice prefix' },
  customer_not_archivable: {
    status: 409,
    title: 'Customer has a live subscription or an unpaid invoice',
  },
  customer_erased: { status: 409, title: 'Customer personal data was erased' },
  customer_archived: { status: 409, title: 'Customer is archived' },
  subscription_exists: { status: 409, title: 'Customer already has a live subscription' },
  subscription_not_active: { status: 409, title: 'Subscription has no running period' },
  subscription_terminated: { status: 409, title: 'Subscription is terminated' },
  plan_change_pending: {
    status: 409,
    title: 'A plan change waits for the close of the period it ended',
  },
  live_mode: { status: 409, title: 'Only available with Stripe test keys' },
  invoice_not_voidable: { status: 409, title: 'Only an unpaid finalized invoice can be voided' },
  endpoint_disabled: { status: 409, title: 'The webhook endpoint is disabled' },
  api_key_revoked: { status: 409, title: 'The API key is revoked or expired' },
  invoice_not_payable: {
    status: 409,
    title: 'Only an unpaid finalized invoice can be marked paid',
  },
  invoice_not_finalized: { status: 409, title: 'A draft invoice has no PDF yet' },
  invoice_not_creditable: {
    status: 409,
    title: 'Credit notes need a finalized, payment_failed or paid invoice',
  },
  payload_too_large: { status: 413, title: 'Request body is too large' },
  idempotency_key_reused: {
    status: 422,
    title: 'Idempotency-Key was already used for a different request',
  },
  invalid_charge_config: { status: 422, title: 'A charge breaks a pricing rule' },
  unknown_metric: { status: 422, title: 'A charge names a metric version that does not exist' },
  credit_exceeds_invoice: {
    status: 422,
    title: 'Credit notes would exceed the invoice total',
  },
  rate_limited: { status: 429, title: 'Rate limit exceeded' },
  login_locked: { status: 429, title: 'Too many failed sign-ins; try again later' },
  internal_error: { status: 500, title: 'Internal error' },
  service_unavailable: { status: 503, title: 'Service temporarily unavailable' },
} as const;

export type ApiErrorCode = keyof typeof API_ERRORS;

/** Builds a Problem Details body for any code, with the status and title given. */
export function problem(
  code: string,
  status: number,
  title: string,
  requestId: string,
  detail?: string,
  errors?: { pointer: string; message: string }[],
): ProblemDetails {
  return {
    type: `${ERROR_TYPE_BASE}${code}`,
    title,
    status,
    ...(detail === undefined ? {} : { detail }),
    code,
    request_id: requestId,
    ...(errors === undefined || errors.length === 0 ? {} : { errors }),
  };
}

export function apiProblem(
  code: ApiErrorCode,
  requestId: string,
  detail?: string,
  errors?: { pointer: string; message: string }[],
): ProblemDetails {
  const { status, title } = API_ERRORS[code];
  return problem(code, status, title, requestId, detail, errors);
}

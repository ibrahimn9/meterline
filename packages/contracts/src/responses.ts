/**
 * Response bodies of the management API, as zod schemas: they document the responses in the
 * OpenAPI file (NFR-DX-02), and the integration tests parse real responses with them so the
 * document cannot drift from what the API sends.
 */
import { z } from 'zod';

const iso = z.iso.datetime({ offset: false, precision: 3 });
const decimal = z.string().regex(/^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/);
const uuid = z.uuid();
/**
 * Integer cents of any size: written with every digit (ADR-004), so beyond 2^53 a client needs a
 * big-integer JSON parser. JSON.parse gives an integral (if rounded) number for those.
 */
const cents = z
  .number()
  .refine(Number.isInteger, 'must be an integer')
  .meta({ description: 'Integer cents, exact; may exceed 2^53.' });

export const problemResponse = z.object({
  type: z.url(),
  title: z.string(),
  status: z.int(),
  detail: z.string().optional(),
  code: z.string(),
  request_id: z.string(),
  errors: z.array(z.object({ pointer: z.string(), message: z.string() })).optional(),
});

export const ingestResponse = z.object({
  accepted: z.int(),
  rejected: z.array(
    z.object({
      index: z.int(),
      transaction_id: z.string().nullable(),
      reason: z.enum([
        'unknown_customer',
        'invalid_timestamp',
        'payload_too_large',
        'invalid_schema',
      ]),
      detail: z.string().optional(),
    }),
  ),
});

const customerRef = z.object({ id: uuid, external_id: z.string() });

/** ADR-019: counted, rejected or pending; the stored properties are the event's own JSON. */
export const eventLookupResponse = z.discriminatedUnion('status', [
  z.object({ transaction_id: z.string(), status: z.literal('pending') }),
  z.object({
    transaction_id: z.string(),
    status: z.literal('rejected'),
    rejections: z.array(
      z.object({ stage: z.enum(['ingest', 'sink']), reason: z.string(), rejected_at: iso }),
    ),
  }),
  z.object({
    transaction_id: z.string(),
    status: z.literal('counted'),
    customer: customerRef,
    timestamp: iso,
    first_seen_at: iso,
    duplicate_count: z.int(),
    last_duplicate_at: iso.nullable(),
    event: z
      .object({
        code: z.string(),
        received_at: iso,
        stored_at: iso,
        properties: z.record(z.string(), z.unknown()),
      })
      .nullable(),
  }),
]);

const metricVersion = z.object({
  id: uuid,
  version: z.int(),
  aggregation: z.enum(['count', 'sum', 'max', 'unique_count']),
  property: z.string().nullable(),
  filters: z.array(
    z.object({ property: z.string(), op: z.enum(['eq', 'in']), values: z.array(z.string()) }),
  ),
  created_at: iso,
});

export const metricResponse = z.object({
  id: uuid,
  code: z.string(),
  name: z.string(),
  created_at: iso,
  current_version: metricVersion.nullable(),
  versions: z.array(metricVersion),
});

const page = <T extends z.ZodType>(item: T) =>
  z.object({ data: z.array(item), next_cursor: z.string().nullable() });

export const metricListResponse = page(metricResponse);

export const metricPreviewResponse = z.object({
  code: z.string(),
  from: iso,
  to: iso,
  matched_events: z.int(),
  quantity: decimal,
  ignored_events: z.int(),
  sample: z.array(
    z.object({
      transaction_id: z.string(),
      timestamp: iso,
      status: z.enum(['counted', 'filtered_out', 'ignored']),
      properties: z.record(z.string(), z.unknown()),
    }),
  ),
});

const tier = z.object({
  up_to: decimal.nullable(),
  unit_price: decimal,
  flat_fee: decimal.optional(),
});
const charge = z.object({
  id: uuid,
  position: z.int(),
  metric_code: z.string(),
  metric_version: z.int(),
  model: z.enum(['flat', 'per_unit', 'graduated', 'volume', 'package']),
  free_units: decimal,
  config: z.union([
    z.object({ amount: decimal }),
    z.object({ unit_price: decimal }),
    z.object({ tiers: z.array(tier) }),
    z.object({ package_size: decimal, package_price: decimal }),
  ]),
});
const planVersion = z.object({
  id: uuid,
  version: z.int(),
  base_fee: decimal,
  created_at: iso,
  charges: z.array(charge),
});

export const planResponse = z.object({
  id: uuid,
  code: z.string(),
  name: z.string(),
  currency: z.literal('EUR'),
  interval: z.literal('monthly'),
  created_at: iso,
  current_version: planVersion.nullable(),
  versions: z.array(planVersion),
});

export const planListResponse = page(planResponse);

const breakdownRow = z.object({
  from: decimal,
  to: decimal.nullable(),
  units: decimal,
  unit_price: decimal,
  flat_fee: decimal,
  subtotal: decimal,
});

export const pricingPreviewResponse = z.object({
  charges: z.array(
    z.object({
      position: z.int(),
      metric_code: z.string().nullable(),
      model: z.enum(['flat', 'per_unit', 'graduated', 'volume', 'package']),
      quantity: decimal,
      free_units: decimal,
      billable_quantity: decimal,
      amount_exact: decimal,
      amount_cents: cents,
      amount: decimal,
      breakdown: z.array(breakdownRow),
    }),
  ),
  base_fee_cents: cents,
  base_fee: decimal,
  total_cents: cents,
  total: decimal,
  curve: z
    .object({
      charge: z.int(),
      points: z.array(z.object({ quantity: decimal, amount_cents: cents, amount: decimal })),
    })
    .nullable(),
});

const usageHead = {
  customer: customerRef,
  metric: z.object({
    code: z.string(),
    version: z.int(),
    aggregation: z.enum(['count', 'sum', 'max', 'unique_count']),
  }),
  from: iso,
  to: iso,
};

export const usageDailyResponse = z.object({
  ...usageHead,
  data: z.array(z.object({ day: z.iso.date(), quantity: decimal })),
});

const aggregate = { quantity: decimal, matched_events: z.int(), ignored_events: z.int() };

export const usageBreakdownResponse = z.object({
  ...usageHead,
  group_by: z.string(),
  groups: z.array(z.object({ value: z.string(), ...aggregate })),
  other: z.object(aggregate).nullable(),
});

export const customerResponse = z.object({
  id: uuid,
  external_id: z.string(),
  name: z.string().nullable(),
  email: z.string().nullable(),
  billing_address: z
    .object({
      line1: z.string(),
      line2: z.string().optional(),
      city: z.string(),
      postal_code: z.string().optional(),
      state: z.string().optional(),
      country: z.string(),
    })
    .nullable(),
  status: z.enum(['active', 'archived']),
  has_payment_method: z.boolean(),
  pii_erased_at: iso.nullable(),
  created_at: iso,
  updated_at: iso,
});

/** Reads (GET one, GET list) add the live subscription, null when there is none (FR-UI-02). */
export const customerReadResponse = customerResponse.extend({
  subscription: z
    .object({
      id: uuid,
      status: z.enum(['pending', 'active', 'terminating']),
      plan: z.object({ code: z.string(), name: z.string(), version: z.int() }),
      current_period_start: iso,
      current_period_end: iso,
    })
    .nullable(),
});

export const customerListResponse = page(customerReadResponse);

/** LLD 5 §A.1: Stripe's hosted setup page for this customer; it expires after 24 h. */
export const paymentMethodSetupResponse = z.object({
  object: z.literal('payment_method_setup'),
  customer_id: uuid,
  url: z.url({ protocol: /^https$/ }),
  expires_at: iso,
});

export const subscriptionResponse = z.object({
  id: uuid,
  customer: customerRef,
  plan: z.object({ code: z.string(), name: z.string(), version: z.int() }),
  status: z.enum(['pending', 'active', 'terminating', 'terminated']),
  started_at: iso,
  anchor_day: z.int().min(1).max(31),
  current_period_start: iso,
  current_period_end: iso,
  terminate_at: iso.nullable(),
  terminated_at: iso.nullable(),
  /** v1.1 (ADR-029): the plan the next period starts on, while a mid-period change waits for its close. */
  next_plan: z.object({ code: z.string(), name: z.string(), version: z.int() }).nullable(),
  created_at: iso,
});

const money = z.string().regex(/^-?(0|[1-9][0-9]*)\.[0-9]{2}$/);

/** A tier row (LLD 4 §2.2), or one side of a late adjustment: billed and current (BR-53). */
const lineBreakdownRow = z.union([
  breakdownRow,
  z.object({ basis: z.enum(['billed', 'current']), quantity: decimal, amount_exact: decimal }),
]);

export const invoiceLineResponse = z.object({
  id: uuid,
  position: z.int(),
  /** `wallet_credit`: prepaid credits applied at close (v1.1, ADR-028), negative. */
  kind: z.enum(['base_fee', 'usage', 'adjustment', 'wallet_credit']),
  description: z.string(),
  charge_id: uuid.nullable(),
  metric_version: z.int().nullable(),
  quantity: decimal.nullable(),
  free_units: decimal.nullable(),
  billable_quantity: decimal.nullable(),
  breakdown: z.array(lineBreakdownRow),
  amount_exact: decimal,
  amount_cents: cents,
  amount: money,
  adjusts_period_start: iso.nullable(),
  adjusts_invoice_id: uuid.nullable(),
});

export const invoiceResponse = z.object({
  id: uuid,
  number: z.string().nullable(),
  status: z.enum(['draft', 'finalized', 'payment_failed', 'paid', 'voided']),
  customer: customerRef.extend({ name: z.string().nullable() }),
  subscription_id: uuid,
  period_start: iso,
  period_end: iso,
  currency: z.literal('EUR'),
  subtotal_cents: cents,
  subtotal: money,
  total_cents: cents,
  total: money,
  credited_cents: cents,
  credited: money,
  finalized_at: iso.nullable(),
  paid_at: iso.nullable(),
  voided_at: iso.nullable(),
  void_reason: z.string().nullable(),
  created_at: iso,
  /** Only with `?expand=lines`. */
  lines: z.array(invoiceLineResponse).optional(),
});

export const invoiceListResponse = page(invoiceResponse);

const billedTotals = { invoice_count: z.int().nonnegative(), billed_cents: cents, billed: money };

/** The overview's money figures (S1, design addition): issued = finalized, failed or paid. */
export const invoiceSummaryResponse = z.object({
  object: z.literal('invoice_summary'),
  from: iso,
  to: iso,
  ...billedTotals,
  /** The window of the same length just before `from`. */
  previous: z.object({ from: iso, to: iso, ...billedTotals }),
  /** Largest first. */
  by_plan: z.array(
    z.object({ plan: z.object({ code: z.string(), name: z.string() }), ...billedTotals }),
  ),
  /** Every invoice whose charge failed, whenever issued; at risk is net of credit notes. */
  payment_failed: z.object({
    invoice_count: z.int().nonnegative(),
    at_risk_cents: cents,
    at_risk: money,
  }),
});

export const creditNoteResponse = z.object({
  id: uuid,
  number: z.string(),
  invoice_id: uuid,
  amount_cents: cents,
  amount: money,
  reason: z.string(),
  created_at: iso,
});

const comparedCents = z.object({ stored: cents, expected: cents });

export const invoiceVerificationResponse = z.object({
  invoice_id: uuid,
  matches: z.boolean(),
  checked_at: iso,
  subtotal_cents: comparedCents,
  total_cents: comparedCents,
  lines: z.array(
    z.object({
      line_id: uuid,
      position: z.int(),
      kind: z.enum(['base_fee', 'usage', 'adjustment', 'wallet_credit']),
      status: z.enum(['match', 'explained', 'pending', 'mismatch']),
      stored_amount_cents: cents,
      expected_amount_cents: cents.nullable(),
      billed_quantity: decimal.nullable(),
      current_quantity: decimal.nullable(),
      explained_by: uuid.nullable(),
      detail: z.string(),
    }),
  ),
});

/** LLD 5 §A.2, FR-PAY-05: every attempt to collect an invoice, Stripe or manual. */
export const paymentAttemptResponse = z.object({
  id: uuid,
  object: z.literal('payment_attempt'),
  invoice_id: uuid,
  attempt: z.int().min(1),
  status: z.enum(['pending', 'requires_action', 'succeeded', 'failed']),
  failure_code: z.string().nullable(),
  stripe_payment_intent_id: z.string().nullable(),
  manual: z.boolean(),
  note: z.string().nullable(),
  created_at: iso,
  updated_at: iso,
});

/** At most a handful per invoice: one page, in attempt order. */
export const paymentAttemptListResponse = z.object({
  data: z.array(paymentAttemptResponse),
  next_cursor: z.null(),
});

export const lineEventsResponse = z.object({
  line_id: uuid,
  metric: z.object({
    code: z.string(),
    aggregation: z.enum(['count', 'sum', 'max', 'unique_count']),
  }),
  period_start: iso,
  period_end: iso,
  next_cursor: z.string().nullable(),
  data: z.array(
    z.object({
      transaction_id: z.string(),
      timestamp: iso,
      ingested_at: iso,
      counted: z.boolean(),
      properties: z.record(z.string(), z.unknown()),
    }),
  ),
});

export const customerUsageResponse = z.object({
  customer: customerRef,
  subscription_id: uuid,
  period_start: iso,
  period_end: iso,
  /** Events are counted in [period_start, usage_to): now, for the current period. */
  usage_to: iso,
  charges: z.array(
    z.object({
      charge_id: uuid,
      metric: z.object({
        code: z.string(),
        name: z.string(),
        version: z.int(),
        aggregation: z.enum(['count', 'sum', 'max', 'unique_count']),
      }),
      model: z.enum(['flat', 'per_unit', 'graduated', 'volume', 'package']),
      quantity: decimal,
      free_units: decimal,
      billable_quantity: decimal,
      breakdown: z.array(breakdownRow),
      amount_exact: decimal,
      amount_cents: cents,
      amount: money,
    }),
  ),
  usage_total_cents: cents,
  usage_total: money,
});

export const upcomingInvoiceResponse = z.object({
  estimate: z.literal(true),
  computed_at: iso,
  customer: customerRef,
  subscription_id: uuid,
  period_start: iso,
  period_end: iso,
  usage_to: iso,
  currency: z.literal('EUR'),
  subtotal_cents: cents,
  subtotal: money,
  total_cents: cents,
  total: money,
  lines: z.array(invoiceLineResponse.omit({ id: true })),
});

/** FR-TEN-03: never the key itself, except once in the creating response. */
export const apiKeyResponse = z.object({
  id: uuid,
  object: z.literal('api_key'),
  name: z.string(),
  scope: z.enum(['ingest', 'admin']),
  /** `ml_ingest_7Hq2`: enough to recognise a key, never enough to use it. */
  display_prefix: z.string(),
  status: z.enum(['active', 'expiring', 'expired', 'revoked']),
  expires_at: iso.nullable(),
  revoked_at: iso.nullable(),
  last_used_at: iso.nullable(),
  created_at: iso,
});

export const createdApiKeyResponse = apiKeyResponse.extend({
  /** Shown once; only its SHA-256 is stored (NFR-SEC-02). */
  key: z.string().regex(/^ml_(ingest|admin)_[A-Za-z0-9]{43}$/),
});

export const apiKeyListResponse = z.object({
  data: z.array(apiKeyResponse),
  next_cursor: z.null(),
});

export const rotatedApiKeyResponse = z.object({
  key: createdApiKeyResponse,
  previous: apiKeyResponse,
});

/** A count of events: small enough for a JSON number (well under 2^53). */
const eventCount = z.int().nonnegative();

/** FR-UI-06: the ingestion overview, zero-filled hour by hour, oldest first. */
export const ingestionStatsResponse = z.object({
  object: z.literal('ingestion_stats'),
  range: z.enum(['24h', '7d']),
  /** Start of the first hour shown. */
  from: iso,
  /** The time the stats were read. */
  to: iso,
  totals: z.object({
    /** Stored events, by the time ingest accepted them; pending ones join when stored. */
    accepted: eventCount,
    /** Stored events received again in the window and deduplicated, each counted once. */
    duplicates: eventCount,
    rejected: eventCount,
  }),
  hourly: z.array(z.object({ hour: iso, accepted: eventCount, rejected: eventCount })),
  /** Largest first. */
  rejections_by_reason: z.array(z.object({ reason: z.string(), count: eventCount })),
  sink: z.object({
    caught_up: z.boolean(),
    /** 0 when caught up; null while a partition has never been stored from. */
    lag_seconds: z.number().nonnegative().nullable(),
  }),
});

export const ingestRejectionResponse = z.object({
  object: z.literal('ingest_rejection'),
  rejected_at: iso,
  stage: z.enum(['ingest', 'sink']),
  reason: z.string(),
  transaction_id: z.string(),
  /** The first 512 bytes of the rejected event, as received (LLD 2 §2). */
  sample: z.string(),
});

export const ingestRejectionListResponse = z.object({
  data: z.array(ingestRejectionResponse),
  next_cursor: z.null(),
});

/** FR-AUD-01/02: one append-only entry; `before`/`after` are the changed object's views. */
export const auditEntryResponse = z.object({
  /** The log's sequence number, as a string: it is a 64-bit integer. */
  id: z.string().regex(/^[0-9]+$/),
  object: z.literal('audit_entry'),
  actor: z.object({ type: z.enum(['user', 'api_key', 'system']), id: z.string() }),
  action: z.string(),
  target: z.object({ type: z.string(), id: z.string() }),
  before: z.unknown(),
  after: z.unknown(),
  request_id: z.string().nullable(),
  created_at: iso,
});

export const auditLogListResponse = z.object({
  data: z.array(auditEntryResponse),
  next_cursor: z.string().nullable(),
});

/** ADR-024: who is signed in, for the dashboard; the CSRF token goes with every write. */
export const sessionResponse = z.object({
  user: z.object({ id: uuid, email: z.string() }),
  tenant: z.object({
    id: uuid,
    name: z.string(),
    invoice_prefix: z.string(),
    grace_hours: z.int(),
    created_at: iso,
  }),
  csrf_token: z.string(),
  expires_at: iso,
  /** Stripe runs in test mode in v1 (NFR-SEC-04); the dashboard shows it on every screen. */
  test_mode: z.boolean(),
});

export const loggedOutResponse = z.object({ status: z.literal('logged_out') });

export const stripeWebhookResponse = z.object({ received: z.literal(true) });

export const healthResponse = z.object({ status: z.enum(['ok', 'ready', 'unavailable']) });

export const webhookEndpointResponse = z.object({
  id: uuid,
  object: z.literal('webhook_endpoint'),
  url: z.url(),
  event_types: z.array(z.string()),
  status: z.enum(['enabled', 'disabled']),
  disabled_reason: z.string().nullable(),
  created_at: iso,
});

/** The secret is shown once, on creation (FR-WHK-03, ADR-008). */
export const createdWebhookEndpointResponse = webhookEndpointResponse.extend({
  secret: z.string().regex(/^whsec_[A-Za-z0-9+/]{43}=$/),
});

export const webhookEndpointListResponse = z.object({
  data: z.array(webhookEndpointResponse),
  next_cursor: z.null(),
});

/** ADR-027. `trigger` is null when a percent threshold has no allowance to apply to. */
export const usageThresholdResponse = z.object({
  id: uuid,
  object: z.literal('usage_threshold'),
  customer: customerRef,
  metric_code: z.string(),
  kind: z.enum(['absolute', 'percent']),
  value: decimal.nullable(),
  percent: decimal.nullable(),
  allowance: decimal.nullable(),
  trigger: decimal.nullable(),
  last_reached: z
    .object({ period_start: iso, threshold: decimal, quantity: decimal, reached_at: iso })
    .nullable(),
  created_at: iso,
});

export const usageThresholdListResponse = z.object({
  data: z.array(usageThresholdResponse),
  next_cursor: z.null(),
});

/** A lot: one top-up and what is left of it (ADR-028). */
const walletLot = z.object({
  id: uuid,
  granted_cents: cents,
  remaining_cents: cents,
  remaining: money,
  expires_at: iso.nullable(),
  created_at: iso,
});

/** `balance_cents` counts lots not expired now; expired lots leave through an expiry (BR-62). */
export const walletResponse = z.object({
  object: z.literal('wallet'),
  customer: customerRef,
  currency: z.literal('EUR'),
  balance_cents: cents,
  balance: money,
  /** Lots with credit left, oldest first: the order they are spent in. */
  lots: z.array(walletLot),
});

export const walletTopUpResponse = z.object({
  id: uuid,
  object: z.literal('wallet_transaction'),
  kind: z.literal('top_up'),
  customer: customerRef,
  amount_cents: cents,
  amount: money,
  reason: z.string(),
  lot: walletLot,
  balance_cents: cents,
  created_at: iso,
});

export const walletTransactionResponse = z.object({
  id: uuid,
  object: z.literal('wallet_transaction'),
  kind: z.enum(['top_up', 'consumption', 'reversal', 'expiry']),
  /** The effect on the wallet: positive for top-ups and reversals, negative otherwise. */
  amount_cents: cents,
  amount: money,
  invoice_id: uuid.nullable(),
  reason: z.string().nullable(),
  /** Double entry (BR-60): debits positive, credits negative, summing to 0. */
  entries: z.array(
    z.object({
      lot_id: uuid,
      account: z.enum(['wallet', 'grants', 'invoices', 'expired']),
      amount_cents: cents,
    }),
  ),
  created_at: iso,
});

export const walletTransactionListResponse = z.object({
  data: z.array(walletTransactionResponse),
  next_cursor: z.string().nullable(),
});

export const deletedResponse = z.object({
  id: uuid,
  object: z.string(),
  deleted: z.literal(true),
});

export const rotatedSecretResponse = z.object({
  id: uuid,
  object: z.literal('webhook_endpoint'),
  secret: z.string().regex(/^whsec_[A-Za-z0-9+/]{43}=$/),
  previous_secret_expires_at: iso,
});

export const webhookTestResponse = z.object({
  message_id: uuid,
  type: z.literal('ping'),
  delivery_id: uuid,
});

export const webhookDeliveryResponse = z.object({
  id: uuid,
  object: z.literal('webhook_delivery'),
  message_id: uuid,
  /** The `webhook-id` header of every attempt. */
  webhook_id: z.string().startsWith('msg_'),
  type: z.string(),
  endpoint: z.object({ id: uuid, url: z.url() }),
  status: z.enum(['pending', 'retrying', 'delivered', 'dead_lettered', 'endpoint_disabled']),
  attempt_count: z.int(),
  next_attempt_at: iso.nullable(),
  last_status_code: z.int().nullable(),
  created_at: iso,
  request: z.object({ body: z.string() }),
  attempts: z.array(
    z.object({
      attempted_at: iso,
      duration_ms: z.int().nullable(),
      status_code: z.int().nullable(),
      error: z.string().nullable(),
      response_snippet: z.string().nullable(),
    }),
  ),
});

export const webhookDeliveryListResponse = z.object({
  data: z.array(webhookDeliveryResponse),
  next_cursor: z.string().nullable(),
});

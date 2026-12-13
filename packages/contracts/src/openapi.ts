/**
 * The OpenAPI 3.1 document (LLD 6, NFR-DX-02), generated from the same zod schemas the services
 * validate with: request bodies from their input side, responses from ./responses.ts. Every
 * operation carries an example. `pnpm openapi:generate` writes packages/contracts/openapi.json;
 * a test fails when the checked-in file and this registry differ, and apps/api tests that every
 * route it serves is documented here (and nothing else).
 */
import { z } from 'zod';

import { customerExternalIdSchema, metricCodeSchema, transactionIdSchema } from './events.ts';
import { createMetricSchema, metricDefinitionSchema, propertyNameSchema } from './catalog.ts';
import { createPlanSchema, planVersionSchema, pricingPreviewSchema } from './plans.ts';
import { API_ERRORS, INGEST_ERRORS } from './problem.ts';
import { createApiKeySchema, rotateApiKeySchema } from './api-keys.ts';
import { loginSchema, signupSchema } from './auth.ts';
import { createCustomerSchema, updateCustomerSchema } from './customers.ts';
import { createWebhookEndpointSchema, updateWebhookEndpointSchema } from './webhook-endpoints.ts';
import { createUsageThresholdSchema } from './usage-thresholds.ts';
import { createTopUpSchema } from './wallets.ts';
import {
  changePlanSchema,
  createSubscriptionSchema,
  terminateSubscriptionSchema,
} from './subscriptions.ts';
import { createCreditNoteSchema, markInvoicePaidSchema, voidInvoiceSchema } from './invoices.ts';
import {
  apiKeyListResponse,
  apiKeyResponse,
  auditLogListResponse,
  createdApiKeyResponse,
  createdWebhookEndpointResponse,
  creditNoteResponse,
  deletedResponse,
  usageThresholdListResponse,
  usageThresholdResponse,
  walletResponse,
  walletTopUpResponse,
  walletTransactionListResponse,
  customerListResponse,
  customerReadResponse,
  customerResponse,
  customerUsageResponse,
  eventLookupResponse,
  ingestionStatsResponse,
  ingestRejectionListResponse,
  healthResponse,
  ingestResponse,
  invoiceListResponse,
  invoiceSummaryResponse,
  invoiceResponse,
  invoiceVerificationResponse,
  loggedOutResponse,
  lineEventsResponse,
  metricListResponse,
  metricPreviewResponse,
  metricResponse,
  paymentAttemptListResponse,
  paymentMethodSetupResponse,
  planListResponse,
  planResponse,
  pricingPreviewResponse,
  problemResponse,
  rotatedApiKeyResponse,
  rotatedSecretResponse,
  sessionResponse,
  stripeWebhookResponse,
  subscriptionResponse,
  upcomingInvoiceResponse,
  usageBreakdownResponse,
  usageDailyResponse,
  webhookDeliveryListResponse,
  webhookDeliveryResponse,
  webhookEndpointListResponse,
  webhookEndpointResponse,
  webhookTestResponse,
} from './responses.ts';

/** admin: an admin key or a dashboard session; session: a dashboard session only (ADR-024). */
type Scope = 'admin' | 'ingest' | 'public' | 'session';

interface Parameter {
  name: string;
  in: 'path' | 'query' | 'header';
  description: string;
  required: boolean;
  schema: z.ZodType;
  example?: string;
}

interface Response {
  description: string;
  schema: z.ZodType;
  example: unknown;
  /** A non-JSON body, documented as binary; `schema` then describes it as a string. */
  contentType?: 'application/pdf';
}

export interface Operation {
  method: 'get' | 'post' | 'patch' | 'delete';
  /** OpenAPI form: /v1/plans/{code}. */
  path: string;
  operationId: string;
  summary: string;
  tag: string;
  scope: Scope;
  /** Requirement ids from LLD 6 §2. */
  requirements: readonly string[];
  /** The service that serves it: the api app or the ingest app. */
  service: 'api' | 'ingest';
  parameters?: readonly Parameter[];
  body?: { schema: z.ZodType; example: unknown };
  /** POSTs that write accept an Idempotency-Key (LLD 6 §1). */
  idempotent?: boolean;
  responses: Readonly<Record<number, Response>>;
  /** Problem codes this operation may answer with, besides 401/403/429/500. */
  problems: readonly string[];
}

const ERROR_TYPE = 'https://meterline.ibrahimhamdani.dev/docs/errors/';

const CUSTOMER_PARAM: Parameter = {
  name: 'customer',
  in: 'path',
  description: 'The customer id (UUID) or `ext:{external_id}` (LLD 6 §1).',
  required: true,
  schema: z.string(),
  example: 'ext:acme-prod',
};

const codeParam = (what: string, example: string): Parameter => ({
  name: 'code',
  in: 'path',
  description: `The ${what} code.`,
  required: true,
  schema: metricCodeSchema,
  example,
});

const PAGE_PARAMS: readonly Parameter[] = [
  {
    name: 'limit',
    in: 'query',
    description: 'Items per page, 1 to 200 (default 50).',
    required: false,
    schema: z.int().min(1).max(200),
  },
  {
    name: 'cursor',
    in: 'query',
    description: 'The `next_cursor` of the previous page.',
    required: false,
    schema: z.string(),
  },
];

const USAGE_PARAMS: readonly Parameter[] = [
  CUSTOMER_PARAM,
  {
    name: 'metric',
    in: 'query',
    description: 'Metric code.',
    required: true,
    schema: metricCodeSchema,
    example: 'llm_tokens',
  },
  {
    name: 'metric_version',
    in: 'query',
    description: 'Metric version; default the current one.',
    required: false,
    schema: z.int().min(1),
  },
  {
    name: 'from',
    in: 'query',
    description:
      'Start, inclusive: a date (UTC midnight) or an instant with offset. Default: `to` − 30 days.',
    required: false,
    schema: z.string(),
    example: '2026-11-01',
  },
  {
    name: 'to',
    in: 'query',
    description: 'End, exclusive (BR-40). Default: now. At most 366 days after `from`.',
    required: false,
    schema: z.string(),
    example: '2026-12-01',
  },
];

const T = '2026-12-12T14:03:00.000Z';
const API_KEY_EXAMPLE = {
  id: '0193b2c4-0000-7000-8000-0000000000b1',
  object: 'api_key',
  name: 'Production ingest',
  scope: 'ingest',
  display_prefix: 'ml_ingest_9fK2',
  status: 'active',
  expires_at: null,
  revoked_at: null,
  last_used_at: '2026-12-12T14:02:58.000Z',
  created_at: '2026-11-03T09:12:00.000Z',
};
const FULL_KEY = 'ml_ingest_9fK2xQ7pLm3vR8sT1uW4yZ6aB0cD2eF5gH7jK9mN1pQ';
const KEY_PARAM: Parameter = {
  name: 'id',
  in: 'path',
  description: 'The API key id.',
  required: true,
  schema: z.uuid(),
  example: '0193b2c4-0000-7000-8000-0000000000b1',
};
const SESSION_EXAMPLE = {
  user: { id: '0193b2c4-0000-7000-8000-0000000000a1', email: 'karim@acme.example' },
  tenant: {
    id: '0193b2c4-0000-7000-8000-0000000000a0',
    name: 'Acme Robotics',
    invoice_prefix: 'ACME',
    grace_hours: 24,
    created_at: T,
  },
  csrf_token: 'Jq4dXo9b0m3l1tq0QWm7sT5vN8yK2pRz',
  expires_at: '2026-12-12T14:33:00.000Z',
  test_mode: true,
};
const ID = '0193b2c4-5d6e-7f80-9a1b-2c3d4e5f6a7b';

const llmTokensMetric = {
  id: ID,
  code: 'llm_tokens',
  name: 'LLM tokens',
  created_at: T,
  current_version: {
    id: ID,
    version: 1,
    aggregation: 'sum',
    property: 'tokens',
    filters: [{ property: 'model', op: 'in', values: ['large', 'xl'] }],
    created_at: T,
  },
  versions: [
    {
      id: ID,
      version: 1,
      aggregation: 'sum',
      property: 'tokens',
      filters: [{ property: 'model', op: 'in', values: ['large', 'xl'] }],
      created_at: T,
    },
  ],
};

const proPlanVersion = {
  id: ID,
  version: 1,
  base_fee: '49.00',
  created_at: T,
  charges: [
    {
      id: ID,
      position: 0,
      metric_code: 'llm_tokens',
      metric_version: 1,
      model: 'graduated',
      free_units: '100000',
      config: {
        tiers: [
          { up_to: '1000000', unit_price: '0.000004' },
          { up_to: '10000000', unit_price: '0.000003' },
          { up_to: null, unit_price: '0.000002' },
        ],
      },
    },
  ],
};

const proPlan = {
  id: ID,
  code: 'pro',
  name: 'Pro',
  currency: 'EUR',
  interval: 'monthly',
  created_at: T,
  current_version: proPlanVersion,
  versions: [proPlanVersion],
};

const proPlanRequest = {
  code: 'pro',
  name: 'Pro',
  currency: 'EUR',
  base_fee: '49.00',
  charges: [
    {
      metric_code: 'llm_tokens',
      model: 'graduated',
      free_units: '100000',
      config: {
        tiers: [
          { up_to: '1000000', unit_price: '0.000004' },
          { up_to: '10000000', unit_price: '0.000003' },
          { up_to: null, unit_price: '0.000002' },
        ],
      },
    },
  ],
};

const usageHeadExample = {
  customer: { id: ID, external_id: 'acme-prod' },
  metric: { code: 'llm_tokens', version: 1, aggregation: 'sum' },
  from: '2026-11-01T00:00:00.000Z',
  to: '2026-11-04T00:00:00.000Z',
};

const acmeCustomer = {
  id: ID,
  external_id: 'acme-prod',
  name: 'Acme Robotics',
  email: 'billing@acme.example',
  billing_address: {
    line1: '1 Example Street',
    city: 'Paris',
    postal_code: '75001',
    country: 'FR',
  },
  status: 'active',
  has_payment_method: false,
  pii_erased_at: null,
  created_at: T,
  updated_at: T,
};
const acmeCustomerRead = {
  ...acmeCustomer,
  subscription: {
    id: '0193b2c4-0000-7000-8000-0000000000e1',
    status: 'active',
    plan: { code: 'pro', name: 'Pro', version: 2 },
    current_period_start: '2026-12-01T00:00:00.000Z',
    current_period_end: '2027-01-01T00:00:00.000Z',
  },
};

const proSubscription = {
  id: ID,
  customer: { id: ID, external_id: 'acme-prod' },
  plan: { code: 'pro', name: 'Pro', version: 1 },
  status: 'active',
  started_at: '2026-11-12T09:30:00.000Z',
  anchor_day: 12,
  current_period_start: '2026-11-12T09:30:00.000Z',
  current_period_end: '2026-12-12T00:00:00.000Z',
  terminate_at: null,
  terminated_at: null,
  next_plan: null,
  created_at: '2026-11-12T09:30:00.000Z',
};

const SUBSCRIPTION_PARAM: Parameter = {
  name: 'id',
  in: 'path',
  description: 'The subscription id.',
  required: true,
  schema: z.uuid(),
  example: ID,
};

const INVOICE_PARAM: Parameter = {
  name: 'id',
  in: 'path',
  description: 'The invoice id.',
  required: true,
  schema: z.uuid(),
  example: ID,
};

const LINE_ID = '0193b2c4-5d6e-7f80-9a1b-2c3d4e5f6a7c';

const THRESHOLD = {
  id: '0193b2d1-0000-7000-8000-00000000a001',
  object: 'usage_threshold' as const,
  customer: { id: '0193b2c4-0000-7000-8000-000000000c01', external_id: 'acme-prod' },
  metric_code: 'llm_tokens',
  kind: 'percent' as const,
  value: null,
  percent: '80',
  allowance: null,
  trigger: '800000',
  last_reached: null,
  created_at: T,
};

const WALLET_TX_ID = '0193b2d1-0000-7000-8000-00000000b001';
const WALLET_LOT = {
  id: '0193b2d1-0000-7000-8000-00000000b002',
  granted_cents: 5000,
  remaining_cents: 5000,
  remaining: '50.00',
  expires_at: '2027-06-30T23:59:59.000Z',
  created_at: T,
};
const WALLET = {
  object: 'wallet' as const,
  customer: { id: '0193b2c4-0000-7000-8000-000000000c01', external_id: 'acme-prod' },
  currency: 'EUR' as const,
  balance_cents: 5000,
  balance: '50.00',
  lots: [WALLET_LOT],
};

const ENDPOINT_PARAM: Parameter = {
  name: 'id',
  in: 'path',
  description: 'The webhook endpoint id.',
  required: true,
  schema: z.uuid(),
  example: '0193b2d1-0000-7000-8000-00000000e001',
};

const ENDPOINT = {
  id: '0193b2d1-0000-7000-8000-00000000e001',
  object: 'webhook_endpoint' as const,
  url: 'https://hooks.acme.example/meterline',
  event_types: ['invoice.finalized', 'invoice.paid'],
  status: 'enabled' as const,
  disabled_reason: null,
  created_at: T,
};

const SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSwAAAAAAAAAAA=';

const DELIVERY = {
  id: '0193b2d1-0000-7000-8000-00000000d001',
  object: 'webhook_delivery' as const,
  message_id: '0193b2d1-0000-7000-8000-00000000c001',
  webhook_id: 'msg_0193b2d1-0000-7000-8000-00000000c001',
  type: 'invoice.finalized',
  endpoint: { id: ENDPOINT.id, url: ENDPOINT.url },
  status: 'dead_lettered' as const,
  attempt_count: 10,
  next_attempt_at: null,
  last_status_code: 503,
  created_at: T,
  request: {
    body: '{"data": {"id": "0193b2c4-0000-7000-8000-000000000042"}, "type": "invoice.finalized"}',
  },
  attempts: [
    {
      attempted_at: T,
      duration_ms: 212,
      status_code: 503,
      error: null,
      response_snippet: 'Service Unavailable',
    },
  ],
};

const acmeInvoice = {
  id: ID,
  number: 'ACME-2026-000042',
  status: 'finalized',
  customer: { id: ID, external_id: 'acme-prod', name: 'Acme Robotics' },
  subscription_id: ID,
  period_start: '2026-11-12T00:00:00.000Z',
  period_end: '2026-12-12T00:00:00.000Z',
  currency: 'EUR',
  subtotal_cents: 11035,
  subtotal: '110.35',
  total_cents: 11035,
  total: '110.35',
  credited_cents: 0,
  credited: '0.00',
  finalized_at: '2026-12-13T00:00:10.120Z',
  paid_at: null,
  voided_at: null,
  void_reason: null,
  created_at: '2026-12-13T00:00:10.120Z',
};

const acmeInvoiceLines = [
  {
    id: LINE_ID,
    position: 1,
    kind: 'base_fee',
    description: 'Pro — base fee',
    charge_id: null,
    metric_version: null,
    quantity: null,
    free_units: null,
    billable_quantity: null,
    breakdown: [],
    amount_exact: '49',
    amount_cents: 4900,
    amount: '49.00',
    adjusts_period_start: null,
    adjusts_invoice_id: null,
  },
  {
    id: LINE_ID,
    position: 2,
    kind: 'usage',
    description: 'LLM tokens',
    charge_id: ID,
    metric_version: 2,
    quantity: '21450000',
    free_units: '100000',
    billable_quantity: '21350000',
    breakdown: [
      {
        from: '0',
        to: '1000000',
        units: '1000000',
        unit_price: '0.000004',
        flat_fee: '0',
        subtotal: '4',
      },
      {
        from: '1000000',
        to: '10000000',
        units: '9000000',
        unit_price: '0.000003',
        flat_fee: '0',
        subtotal: '27',
      },
      {
        from: '10000000',
        to: null,
        units: '11350000',
        unit_price: '0.000002',
        flat_fee: '0',
        subtotal: '22.7',
      },
    ],
    amount_exact: '53.7',
    amount_cents: 5370,
    amount: '53.70',
    adjusts_period_start: null,
    adjusts_invoice_id: null,
  },
  {
    id: LINE_ID,
    position: 3,
    kind: 'adjustment',
    description: 'Late usage for 12 Oct – 12 Nov (LLM tokens)',
    charge_id: ID,
    metric_version: 2,
    quantity: '3823333',
    free_units: '100000',
    billable_quantity: null,
    breakdown: [
      { basis: 'billed', quantity: '18000000', amount_exact: '46.8' },
      { basis: 'current', quantity: '21823333', amount_exact: '54.446666' },
    ],
    amount_exact: '7.646666',
    amount_cents: 765,
    amount: '7.65',
    adjusts_period_start: '2026-10-12T00:00:00.000Z',
    adjusts_invoice_id: ID,
  },
];

const ingestEventDoc = z.strictObject({
  transaction_id: transactionIdSchema,
  customer_external_id: customerExternalIdSchema,
  code: metricCodeSchema,
  timestamp: z.iso.datetime({ offset: true }).optional(),
  properties: z.record(z.string(), z.unknown()),
});

const event = {
  transaction_id: 'evt_01J9Z6',
  customer_external_id: 'acme-prod',
  code: 'llm_tokens',
  timestamp: '2026-12-12T14:02:58.120Z',
  properties: { tokens: 1250, model: 'large' },
};

const accepted: Response = {
  description: 'Accepted events are durable in the event log; rejected ones are listed.',
  schema: ingestResponse,
  example: { accepted: 1, rejected: [] },
};

export const OPERATIONS: readonly Operation[] = [
  {
    method: 'post',
    path: '/v1/events',
    operationId: 'sendEvent',
    summary: 'Send one usage event',
    tag: 'Ingestion',
    scope: 'ingest',
    requirements: ['FR-ING-01'],
    service: 'ingest',
    body: { schema: ingestEventDoc, example: event },
    responses: { 202: accepted },
    problems: ['invalid_request', 'payload_too_large'],
  },
  {
    method: 'post',
    path: '/v1/events/batch',
    operationId: 'sendEventBatch',
    summary: 'Send up to 1,000 usage events',
    tag: 'Ingestion',
    scope: 'ingest',
    requirements: ['FR-ING-02'],
    service: 'ingest',
    body: {
      schema: z.strictObject({ events: z.array(ingestEventDoc).min(1).max(1000) }),
      example: { events: [event] },
    },
    responses: { 202: accepted },
    problems: ['invalid_request', 'payload_too_large'],
  },
  {
    method: 'get',
    path: '/v1/events/{transaction_id}',
    operationId: 'getEvent',
    summary: 'What happened to one event: counted, rejected or pending (ADR-019)',
    tag: 'Ingestion',
    scope: 'admin',
    requirements: ['FR-ING-10'],
    service: 'api',
    parameters: [
      {
        name: 'transaction_id',
        in: 'path',
        description: 'The event transaction_id.',
        required: true,
        schema: transactionIdSchema,
        example: 'evt_01J9Z6',
      },
    ],
    responses: {
      200: {
        description: 'The event status.',
        schema: eventLookupResponse,
        example: {
          transaction_id: 'evt_01J9Z6',
          status: 'counted',
          customer: { id: ID, external_id: 'acme-prod' },
          timestamp: '2026-12-12T14:02:58.120Z',
          first_seen_at: '2026-12-12T14:02:58.300Z',
          duplicate_count: 0,
          last_duplicate_at: null,
          event: {
            code: 'llm_tokens',
            received_at: '2026-12-12T14:02:58.300Z',
            stored_at: '2026-12-12T14:02:59.010Z',
            properties: { tokens: 1250, model: 'large' },
          },
        },
      },
    },
    problems: ['invalid_request', 'not_found'],
  },
  {
    method: 'get',
    path: '/v1/ingestion/stats',
    operationId: 'getIngestionStats',
    summary: 'Accepted, duplicate and rejected events per hour, and the sink lag',
    tag: 'Ingestion',
    scope: 'admin',
    requirements: ['FR-UI-06'],
    service: 'api',
    parameters: [
      {
        name: 'range',
        in: 'query',
        description: 'The last 24 hours (default) or the last 7 days, in whole hours.',
        required: false,
        schema: z.enum(['24h', '7d']),
        example: '24h',
      },
    ],
    responses: {
      200: {
        description: 'Totals, an hourly series with every hour present, and rejection reasons.',
        schema: ingestionStatsResponse,
        example: {
          object: 'ingestion_stats',
          range: '24h',
          from: '2026-12-11T15:00:00.000Z',
          to: T,
          totals: { accepted: 1284019, duplicates: 9812, rejected: 10233 },
          hourly: [{ hour: '2026-12-11T15:00:00.000Z', accepted: 53120, rejected: 412 }],
          rejections_by_reason: [
            { reason: 'unknown_customer', count: 7904 },
            { reason: 'invalid_timestamp', count: 2101 },
            { reason: 'invalid_schema', count: 228 },
          ],
          sink: { caught_up: true, lag_seconds: 0 },
        },
      },
    },
    problems: ['invalid_request'],
  },
  {
    method: 'get',
    path: '/v1/ingestion/rejections',
    operationId: 'listIngestionRejections',
    summary: 'The newest rejected events with a sample of each (kept 30 days)',
    tag: 'Ingestion',
    scope: 'admin',
    requirements: ['FR-UI-06'],
    service: 'api',
    parameters: [
      {
        name: 'reason',
        in: 'query',
        description: 'Only rejections for this reason, e.g. `unknown_customer`.',
        required: false,
        schema: z.string().min(1).max(64),
        example: 'unknown_customer',
      },
      {
        name: 'limit',
        in: 'query',
        description: 'How many, 1 to 200 (default 50).',
        required: false,
        schema: z.int().min(1).max(200),
      },
    ],
    responses: {
      200: {
        description: 'Newest first.',
        schema: ingestRejectionListResponse,
        example: {
          data: [
            {
              object: 'ingest_rejection',
              rejected_at: T,
              stage: 'ingest',
              reason: 'unknown_customer',
              transaction_id: 'req_01JF3Q8Z',
              sample:
                '{"transaction_id":"req_01JF3Q8Z","customer_external_id":"acme-stg","code":"llm_tokens"}',
            },
          ],
          next_cursor: null,
        },
      },
    },
    problems: ['invalid_request'],
  },
  {
    method: 'get',
    path: '/v1/customers/{customer}/usage/daily',
    operationId: 'getUsageDaily',
    summary: 'Daily usage of one metric over a date range',
    tag: 'Usage',
    scope: 'admin',
    requirements: ['FR-USG-03'],
    service: 'api',
    parameters: USAGE_PARAMS,
    responses: {
      200: {
        description:
          'Every UTC day of the range, 0 for days without matching events. For max and unique_count the days do not add up to a period.',
        schema: usageDailyResponse,
        example: {
          ...usageHeadExample,
          data: [
            { day: '2026-11-01', quantity: '1250000' },
            { day: '2026-11-02', quantity: '0' },
            { day: '2026-11-03', quantity: '980500' },
          ],
        },
      },
    },
    problems: ['invalid_request', 'not_found'],
  },
  {
    method: 'get',
    path: '/v1/customers/{customer}/usage/breakdown',
    operationId: 'getUsageBreakdown',
    summary: 'Usage of one metric grouped by one event property',
    tag: 'Usage',
    scope: 'admin',
    requirements: ['FR-USG-04'],
    service: 'api',
    parameters: [
      ...USAGE_PARAMS,
      {
        name: 'group_by',
        in: 'query',
        description: 'The event property to group by.',
        required: true,
        schema: propertyNameSchema,
        example: 'model',
      },
    ],
    responses: {
      200: {
        description: 'The 50 largest groups, largest first; everything else in `other`.',
        schema: usageBreakdownResponse,
        example: {
          ...usageHeadExample,
          group_by: 'model',
          groups: [
            { value: 'large', quantity: '1900000', matched_events: 1520, ignored_events: 0 },
            { value: 'xl', quantity: '330500', matched_events: 120, ignored_events: 2 },
          ],
          other: null,
        },
      },
    },
    problems: ['invalid_request', 'not_found'],
  },
  {
    method: 'post',
    path: '/v1/customers/{customer}/usage-thresholds',
    operationId: 'createUsageThreshold',
    summary: 'Alert when a metric reaches a quantity or a percentage of an allowance (v1.1)',
    tag: 'Usage',
    scope: 'admin',
    requirements: ['FR-ALR-01'],
    service: 'api',
    idempotent: true,
    parameters: [CUSTOMER_PARAM],
    body: {
      schema: createUsageThresholdSchema,
      example: { metric_code: 'llm_tokens', kind: 'percent', percent: '80' },
    },
    responses: {
      201: {
        description:
          'The threshold. `trigger` is the quantity it fires at under the current plan; a percent threshold without `allowance` takes the free units of the plan charge on the metric, and has `trigger: null` when there are none. The worker checks every 5 minutes and sends `usage.threshold_reached` once per period (ADR-027).',
        schema: usageThresholdResponse,
        example: THRESHOLD,
      },
    },
    problems: ['invalid_request', 'not_found', 'idempotency_key_reused', 'payload_too_large'],
  },
  {
    method: 'get',
    path: '/v1/customers/{customer}/usage-thresholds',
    operationId: 'listUsageThresholds',
    summary: 'List the customer’s usage thresholds (v1.1)',
    tag: 'Usage',
    scope: 'admin',
    requirements: ['FR-ALR-01'],
    service: 'api',
    parameters: [CUSTOMER_PARAM],
    responses: {
      200: {
        description: 'Every threshold of the customer (at most 20), oldest first.',
        schema: usageThresholdListResponse,
        example: {
          data: [
            {
              ...THRESHOLD,
              last_reached: {
                period_start: '2026-12-01T00:00:00.000Z',
                threshold: '800000',
                quantity: '812345',
                reached_at: T,
              },
            },
          ],
          next_cursor: null,
        },
      },
    },
    problems: ['not_found'],
  },
  {
    method: 'delete',
    path: '/v1/customers/{customer}/usage-thresholds/{id}',
    operationId: 'deleteUsageThreshold',
    summary: 'Delete a usage threshold and its record of when it fired (v1.1)',
    tag: 'Usage',
    scope: 'admin',
    requirements: ['FR-ALR-01'],
    service: 'api',
    parameters: [
      CUSTOMER_PARAM,
      {
        name: 'id',
        in: 'path',
        description: 'The usage threshold id.',
        required: true,
        schema: z.uuid(),
        example: THRESHOLD.id,
      },
    ],
    responses: {
      200: {
        description: 'Deleted.',
        schema: deletedResponse,
        example: { id: THRESHOLD.id, object: 'usage_threshold', deleted: true },
      },
    },
    problems: ['not_found'],
  },
  {
    method: 'post',
    path: '/v1/customers/{customer}/wallet/top-ups',
    operationId: 'createWalletTopUp',
    summary: 'Grant prepaid credits to a customer, optionally expiring (v1.1)',
    tag: 'Customers',
    scope: 'admin',
    requirements: ['FR-WAL-01', 'BR-60'],
    service: 'api',
    idempotent: true,
    parameters: [CUSTOMER_PARAM],
    body: {
      schema: createTopUpSchema,
      example: {
        amount_cents: 5000,
        reason: 'Launch promotion',
        expires_at: '2027-06-30T23:59:59Z',
      },
    },
    responses: {
      201: {
        description:
          'The top-up transaction and its lot. Credits are applied to invoice totals at period close, oldest lot first, before Stripe charges the rest (FR-WAL-02, ADR-028).',
        schema: walletTopUpResponse,
        example: {
          id: WALLET_TX_ID,
          object: 'wallet_transaction',
          kind: 'top_up',
          customer: WALLET.customer,
          amount_cents: 5000,
          amount: '50.00',
          reason: 'Launch promotion',
          lot: WALLET_LOT,
          balance_cents: 5000,
          created_at: T,
        },
      },
    },
    problems: [
      'invalid_request',
      'not_found',
      'customer_archived',
      'idempotency_key_reused',
      'payload_too_large',
    ],
  },
  {
    method: 'get',
    path: '/v1/customers/{customer}/wallet',
    operationId: 'getWallet',
    summary: 'Usable balance and the lots it is made of (v1.1)',
    tag: 'Customers',
    scope: 'admin',
    requirements: ['FR-WAL-01', 'BR-60', 'BR-62'],
    service: 'api',
    parameters: [CUSTOMER_PARAM],
    responses: {
      200: {
        description:
          'The balance is derived from the ledger entries of lots not expired now; it is never stored (BR-60).',
        schema: walletResponse,
        example: WALLET,
      },
    },
    problems: ['not_found'],
  },
  {
    method: 'get',
    path: '/v1/customers/{customer}/wallet/transactions',
    operationId: 'listWalletTransactions',
    summary: 'The wallet ledger, newest first, with double-entry lines (v1.1)',
    tag: 'Customers',
    scope: 'admin',
    requirements: ['FR-WAL-01', 'BR-60'],
    service: 'api',
    parameters: [CUSTOMER_PARAM, ...PAGE_PARAMS],
    responses: {
      200: {
        description:
          'Top-ups, consumptions by invoices, reversals by voids and expiries. The entries of each transaction sum to 0.',
        schema: walletTransactionListResponse,
        example: {
          data: [
            {
              id: WALLET_TX_ID,
              object: 'wallet_transaction',
              kind: 'top_up',
              amount_cents: 5000,
              amount: '50.00',
              invoice_id: null,
              reason: 'Launch promotion',
              entries: [
                { lot_id: WALLET_LOT.id, account: 'grants', amount_cents: 5000 },
                { lot_id: WALLET_LOT.id, account: 'wallet', amount_cents: -5000 },
              ],
              created_at: T,
            },
          ],
          next_cursor: null,
        },
      },
    },
    problems: ['invalid_request', 'not_found'],
  },
  {
    method: 'post',
    path: '/v1/metrics',
    operationId: 'createMetric',
    summary: 'Create a metric (version 1)',
    tag: 'Catalog',
    scope: 'admin',
    requirements: ['FR-MET-01', 'FR-MET-02', 'FR-MET-03'],
    service: 'api',
    idempotent: true,
    body: {
      schema: createMetricSchema,
      example: {
        code: 'llm_tokens',
        name: 'LLM tokens',
        aggregation: 'sum',
        property: 'tokens',
        filters: [{ property: 'model', op: 'in', values: ['large', 'xl'] }],
      },
    },
    responses: {
      201: { description: 'The new metric.', schema: metricResponse, example: llmTokensMetric },
    },
    problems: ['invalid_request', 'already_exists', 'idempotency_key_reused', 'payload_too_large'],
  },
  {
    method: 'get',
    path: '/v1/metrics',
    operationId: 'listMetrics',
    summary: 'List metrics by code',
    tag: 'Catalog',
    scope: 'admin',
    requirements: [],
    service: 'api',
    parameters: PAGE_PARAMS,
    responses: {
      200: {
        description: 'One page.',
        schema: metricListResponse,
        example: { data: [llmTokensMetric], next_cursor: null },
      },
    },
    problems: ['invalid_request'],
  },
  {
    method: 'get',
    path: '/v1/metrics/{code}',
    operationId: 'getMetric',
    summary: 'Read a metric with its versions',
    tag: 'Catalog',
    scope: 'admin',
    requirements: [],
    service: 'api',
    parameters: [codeParam('metric', 'llm_tokens')],
    responses: {
      200: { description: 'The metric.', schema: metricResponse, example: llmTokensMetric },
    },
    problems: ['invalid_request', 'not_found'],
  },
  {
    method: 'post',
    path: '/v1/metrics/{code}/versions',
    operationId: 'createMetricVersion',
    summary: 'New metric version (aggregation, property or filters change)',
    tag: 'Catalog',
    scope: 'admin',
    requirements: ['FR-MET-05'],
    service: 'api',
    idempotent: true,
    parameters: [codeParam('metric', 'llm_tokens')],
    body: { schema: metricDefinitionSchema, example: { aggregation: 'sum', property: 'tokens' } },
    responses: {
      201: {
        description: 'The metric with the new version.',
        schema: metricResponse,
        example: llmTokensMetric,
      },
    },
    problems: ['invalid_request', 'not_found', 'idempotency_key_reused', 'payload_too_large'],
  },
  {
    method: 'post',
    path: '/v1/metrics/{code}/preview',
    operationId: 'previewMetric',
    summary: 'Run a draft definition over the last 7 days of events, no save',
    tag: 'Catalog',
    scope: 'admin',
    requirements: [],
    service: 'api',
    parameters: [codeParam('metric', 'llm_tokens')],
    body: { schema: metricDefinitionSchema, example: { aggregation: 'sum', property: 'tokens' } },
    responses: {
      200: {
        description: 'The tenant-wide aggregate and the 20 newest events with their status.',
        schema: metricPreviewResponse,
        example: {
          code: 'llm_tokens',
          from: '2026-12-05T14:03:00.000Z',
          to: T,
          matched_events: 2,
          quantity: '1340',
          ignored_events: 1,
          sample: [
            {
              transaction_id: 'evt_01J9Z6',
              timestamp: '2026-12-12T14:02:58.120Z',
              status: 'counted',
              properties: { tokens: 1250, model: 'large' },
            },
            {
              transaction_id: 'evt_01J9Z5',
              timestamp: '2026-12-12T14:01:12.000Z',
              status: 'ignored',
              properties: { tokens: 'n/a', model: 'large' },
            },
          ],
        },
      },
    },
    problems: ['invalid_request', 'payload_too_large'],
  },
  {
    method: 'post',
    path: '/v1/plans',
    operationId: 'createPlan',
    summary: 'Create a plan with charges (version 1)',
    tag: 'Catalog',
    scope: 'admin',
    requirements: ['FR-PLN-01', 'FR-PLN-02', 'FR-PLN-03', 'FR-PLN-04', 'FR-PLN-05'],
    service: 'api',
    idempotent: true,
    body: { schema: createPlanSchema, example: proPlanRequest },
    responses: { 201: { description: 'The new plan.', schema: planResponse, example: proPlan } },
    problems: [
      'invalid_request',
      'already_exists',
      'invalid_charge_config',
      'unknown_metric',
      'idempotency_key_reused',
      'payload_too_large',
    ],
  },
  {
    method: 'get',
    path: '/v1/plans',
    operationId: 'listPlans',
    summary: 'List plans by code',
    tag: 'Catalog',
    scope: 'admin',
    requirements: [],
    service: 'api',
    parameters: PAGE_PARAMS,
    responses: {
      200: {
        description: 'One page.',
        schema: planListResponse,
        example: { data: [proPlan], next_cursor: null },
      },
    },
    problems: ['invalid_request'],
  },
  {
    method: 'get',
    path: '/v1/plans/{code}',
    operationId: 'getPlan',
    summary: 'Read a plan: latest version and history',
    tag: 'Catalog',
    scope: 'admin',
    requirements: [],
    service: 'api',
    parameters: [codeParam('plan', 'pro')],
    responses: { 200: { description: 'The plan.', schema: planResponse, example: proPlan } },
    problems: ['invalid_request', 'not_found'],
  },
  {
    method: 'post',
    path: '/v1/plans/{code}/versions',
    operationId: 'createPlanVersion',
    summary: 'New plan version; subscriptions stay on theirs until migrated',
    tag: 'Catalog',
    scope: 'admin',
    requirements: ['FR-PLN-06'],
    service: 'api',
    idempotent: true,
    parameters: [codeParam('plan', 'pro')],
    body: {
      schema: planVersionSchema,
      example: { base_fee: '59.00', charges: proPlanRequest.charges },
    },
    responses: {
      201: {
        description: 'The plan with the new version.',
        schema: planResponse,
        example: proPlan,
      },
    },
    problems: [
      'invalid_request',
      'not_found',
      'invalid_charge_config',
      'unknown_metric',
      'idempotency_key_reused',
      'payload_too_large',
    ],
  },
  {
    method: 'post',
    path: '/v1/pricing/preview',
    operationId: 'previewPricing',
    summary: 'Price draft charges at given quantities, with breakdown',
    tag: 'Catalog',
    scope: 'admin',
    requirements: ['FR-PLN-07'],
    service: 'api',
    body: {
      schema: pricingPreviewSchema,
      example: {
        base_fee: '49.00',
        charges: [{ ...proPlanRequest.charges[0], quantity: '21450000' }],
      },
    },
    responses: {
      200: {
        description: 'Each charge priced as on an invoice, the base fee and the total.',
        schema: pricingPreviewResponse,
        example: {
          charges: [
            {
              position: 0,
              metric_code: 'llm_tokens',
              model: 'graduated',
              quantity: '21450000',
              free_units: '100000',
              billable_quantity: '21350000',
              amount_exact: '53.7',
              amount_cents: 5370,
              amount: '53.70',
              breakdown: [
                {
                  from: '0',
                  to: '1000000',
                  units: '1000000',
                  unit_price: '0.000004',
                  flat_fee: '0',
                  subtotal: '4',
                },
                {
                  from: '1000000',
                  to: '10000000',
                  units: '9000000',
                  unit_price: '0.000003',
                  flat_fee: '0',
                  subtotal: '27',
                },
                {
                  from: '10000000',
                  to: null,
                  units: '11350000',
                  unit_price: '0.000002',
                  flat_fee: '0',
                  subtotal: '22.7',
                },
              ],
            },
          ],
          base_fee_cents: 4900,
          base_fee: '49.00',
          total_cents: 10270,
          total: '102.70',
          curve: null,
        },
      },
    },
    problems: ['invalid_request', 'invalid_charge_config', 'payload_too_large'],
  },
  {
    method: 'post',
    path: '/v1/customers',
    operationId: 'createCustomer',
    summary: 'Create a customer, or return the one with this external_id',
    tag: 'Customers',
    scope: 'admin',
    requirements: ['FR-CUS-01', 'FR-CUS-02'],
    service: 'api',
    idempotent: true,
    body: {
      schema: createCustomerSchema,
      example: {
        external_id: 'acme-prod',
        name: 'Acme Robotics',
        email: 'billing@acme.example',
        billing_address: {
          line1: '1 Example Street',
          city: 'Paris',
          postal_code: '75001',
          country: 'FR',
        },
      },
    },
    responses: {
      201: { description: 'Created.', schema: customerResponse, example: acmeCustomer },
      200: {
        description: 'A customer with this external_id exists; returned unchanged.',
        schema: customerResponse,
        example: acmeCustomer,
      },
    },
    problems: ['invalid_request', 'idempotency_key_reused', 'payload_too_large'],
  },
  {
    method: 'get',
    path: '/v1/customers',
    operationId: 'listCustomers',
    summary: 'List customers, newest first; search by external_id, name or email',
    tag: 'Customers',
    scope: 'admin',
    requirements: ['FR-CUS-03'],
    service: 'api',
    parameters: [
      {
        name: 'q',
        in: 'query',
        description: 'External id prefix, or part of the name or email (case-insensitive).',
        required: false,
        schema: z.string().min(1).max(255),
        example: 'acme',
      },
      {
        name: 'status',
        in: 'query',
        description: 'Only active or only archived customers.',
        required: false,
        schema: z.enum(['active', 'archived']),
      },
      ...PAGE_PARAMS,
    ],
    responses: {
      200: {
        description: 'One page.',
        schema: customerListResponse,
        example: { data: [acmeCustomerRead], next_cursor: null },
      },
    },
    problems: ['invalid_request'],
  },
  {
    method: 'get',
    path: '/v1/customers/{customer}',
    operationId: 'getCustomer',
    summary: 'Read a customer',
    tag: 'Customers',
    scope: 'admin',
    requirements: ['FR-CUS-03'],
    service: 'api',
    parameters: [CUSTOMER_PARAM],
    responses: {
      200: {
        description: 'The customer with its live subscription, if any.',
        schema: customerReadResponse,
        example: acmeCustomerRead,
      },
    },
    problems: ['not_found'],
  },
  {
    method: 'patch',
    path: '/v1/customers/{customer}',
    operationId: 'updateCustomer',
    summary: 'Update name, email or billing address (null clears)',
    tag: 'Customers',
    scope: 'admin',
    requirements: ['FR-CUS-03'],
    service: 'api',
    parameters: [CUSTOMER_PARAM],
    body: { schema: updateCustomerSchema, example: { email: 'invoices@acme.example' } },
    responses: {
      200: {
        description: 'The updated customer.',
        schema: customerResponse,
        example: acmeCustomer,
      },
    },
    problems: ['invalid_request', 'not_found', 'customer_erased', 'payload_too_large'],
  },
  {
    method: 'post',
    path: '/v1/customers/{customer}/archive',
    operationId: 'archiveCustomer',
    summary:
      'Archive a customer with no live subscription and no unpaid invoice; its events are rejected',
    tag: 'Customers',
    scope: 'admin',
    requirements: ['FR-CUS-05'],
    service: 'api',
    idempotent: true,
    parameters: [CUSTOMER_PARAM],
    responses: {
      200: {
        description: 'The archived customer.',
        schema: customerResponse,
        example: { ...acmeCustomer, status: 'archived' },
      },
    },
    problems: ['invalid_request', 'not_found', 'customer_not_archivable', 'idempotency_key_reused'],
  },
  {
    method: 'post',
    path: '/v1/customers/{customer}/erase',
    operationId: 'eraseCustomer',
    summary: 'Pseudonymize personal data; invoices are kept',
    tag: 'Customers',
    scope: 'admin',
    requirements: ['FR-CUS-06', 'NFR-PRIV-02'],
    service: 'api',
    idempotent: true,
    parameters: [CUSTOMER_PARAM],
    responses: {
      200: {
        description:
          'The erased customer: contact data cleared, external_id replaced by erased:{id}.',
        schema: customerResponse,
        example: {
          ...acmeCustomer,
          external_id: `erased:${ID}`,
          name: null,
          email: null,
          billing_address: null,
          pii_erased_at: T,
        },
      },
    },
    problems: ['invalid_request', 'not_found', 'idempotency_key_reused'],
  },
  {
    method: 'post',
    path: '/v1/customers/{customer}/payment-method-setup',
    operationId: 'createPaymentMethodSetup',
    summary: 'Get a Stripe-hosted page where the customer saves a card',
    tag: 'Customers',
    scope: 'admin',
    requirements: ['FR-CUS-04'],
    service: 'api',
    parameters: [CUSTOMER_PARAM],
    responses: {
      200: {
        description:
          'Send the customer to `url`. Stripe returns them to the dashboard; the card becomes ' +
          'the default payment method once Stripe confirms it (webhook).',
        schema: paymentMethodSetupResponse,
        example: {
          object: 'payment_method_setup',
          customer_id: ID,
          url: 'https://checkout.stripe.com/c/pay/cs_test_a1b2c3',
          expires_at: T,
        },
      },
    },
    problems: [
      'invalid_request',
      'not_found',
      'customer_erased',
      'customer_archived',
      'service_unavailable',
    ],
  },
  {
    method: 'get',
    path: '/v1/customers/{customer}/usage',
    operationId: 'getCustomerUsage',
    summary: 'Usage of the live subscription priced per charge, for the current or a past period',
    tag: 'Usage',
    scope: 'admin',
    requirements: ['FR-USG-01'],
    service: 'api',
    parameters: [
      CUSTOMER_PARAM,
      {
        name: 'period',
        in: 'query',
        description:
          '`current` (default, counted up to now), `previous` (the period invoiced last), or a period start as an ISO 8601 instant.',
        required: false,
        schema: z.string(),
        example: 'current',
      },
    ],
    responses: {
      200: {
        description: 'Each charge with its quantity, free units, tiers and amount.',
        schema: customerUsageResponse,
        example: {
          customer: { id: ID, external_id: 'acme-prod' },
          subscription_id: ID,
          period_start: '2026-11-12T00:00:00.000Z',
          period_end: '2026-12-12T00:00:00.000Z',
          usage_to: T,
          charges: [
            {
              charge_id: ID,
              metric: { code: 'llm_tokens', name: 'LLM tokens', version: 2, aggregation: 'sum' },
              model: 'graduated',
              quantity: '1250000',
              free_units: '100000',
              billable_quantity: '1150000',
              breakdown: [
                {
                  from: '0',
                  to: '1000000',
                  units: '1000000',
                  unit_price: '0.000004',
                  flat_fee: '0',
                  subtotal: '4',
                },
                {
                  from: '1000000',
                  to: '10000000',
                  units: '150000',
                  unit_price: '0.000003',
                  flat_fee: '0',
                  subtotal: '0.45',
                },
              ],
              amount_exact: '4.45',
              amount_cents: 445,
              amount: '4.45',
            },
          ],
          usage_total_cents: 445,
          usage_total: '4.45',
        },
      },
    },
    problems: ['invalid_request', 'not_found', 'subscription_not_active'],
  },
  {
    method: 'get',
    path: '/v1/customers/{customer}/upcoming-invoice',
    operationId: 'getUpcomingInvoice',
    summary: "Estimate of the current period's invoice if it closed now",
    tag: 'Usage',
    scope: 'admin',
    requirements: ['FR-USG-02'],
    service: 'api',
    parameters: [CUSTOMER_PARAM],
    responses: {
      200: {
        description:
          'Labelled an estimate: usage counted up to now, the full base fee of the period, late usage and carried credit as the invoice will show them. Cached for 30 seconds.',
        schema: upcomingInvoiceResponse,
        example: {
          estimate: true,
          computed_at: T,
          customer: { id: ID, external_id: 'acme-prod' },
          subscription_id: ID,
          period_start: '2026-11-12T00:00:00.000Z',
          period_end: '2026-12-12T00:00:00.000Z',
          usage_to: T,
          currency: 'EUR',
          subtotal_cents: 10270,
          subtotal: '102.70',
          total_cents: 10270,
          total: '102.70',
          lines: acmeInvoiceLines
            .slice(0, 2)
            .map((line) => Object.fromEntries(Object.entries(line).filter(([k]) => k !== 'id'))),
        },
      },
    },
    problems: ['not_found', 'subscription_not_active'],
  },
  {
    method: 'post',
    path: '/v1/subscriptions',
    operationId: 'createSubscription',
    summary: 'Subscribe a customer to a plan, now or from a future start',
    tag: 'Subscriptions',
    scope: 'admin',
    requirements: ['FR-SUB-01', 'FR-SUB-02', 'FR-SUB-03'],
    service: 'api',
    idempotent: true,
    body: {
      schema: createSubscriptionSchema,
      example: { customer: 'ext:acme-prod', plan_code: 'pro' },
    },
    responses: {
      201: {
        description:
          'The subscription: active if it starts now, pending if later. Periods are anchored on the start day (UTC).',
        schema: subscriptionResponse,
        example: proSubscription,
      },
    },
    problems: [
      'invalid_request',
      'not_found',
      'customer_archived',
      'subscription_exists',
      'idempotency_key_reused',
      'payload_too_large',
    ],
  },
  {
    method: 'get',
    path: '/v1/subscriptions/{id}',
    operationId: 'getSubscription',
    summary: 'Read a subscription',
    tag: 'Subscriptions',
    scope: 'admin',
    requirements: [],
    service: 'api',
    parameters: [SUBSCRIPTION_PARAM],
    responses: {
      200: {
        description: 'The subscription.',
        schema: subscriptionResponse,
        example: proSubscription,
      },
    },
    problems: ['not_found'],
  },
  {
    method: 'post',
    path: '/v1/subscriptions/{id}/terminate',
    operationId: 'terminateSubscription',
    summary: 'Terminate now (final invoice after the grace window) or at period end',
    tag: 'Subscriptions',
    scope: 'admin',
    requirements: ['FR-SUB-04', 'BR-43'],
    service: 'api',
    idempotent: true,
    parameters: [SUBSCRIPTION_PARAM],
    body: { schema: terminateSubscriptionSchema, example: { when: 'now' } },
    responses: {
      200: {
        description: 'The terminated (or terminating) subscription.',
        schema: subscriptionResponse,
        example: {
          ...proSubscription,
          status: 'terminated',
          current_period_end: T,
          terminate_at: T,
          terminated_at: T,
        },
      },
    },
    problems: [
      'invalid_request',
      'not_found',
      'subscription_terminated',
      'plan_change_pending',
      'idempotency_key_reused',
      'payload_too_large',
    ],
  },
  {
    method: 'post',
    path: '/v1/subscriptions/{id}/change-plan',
    operationId: 'changeSubscriptionPlan',
    summary: 'Change the plan now: the period so far is invoiced on the old plan (v1.1)',
    tag: 'Subscriptions',
    scope: 'admin',
    requirements: ['FR-SUB-06', 'BR-42'],
    service: 'api',
    idempotent: true,
    parameters: [SUBSCRIPTION_PARAM],
    body: { schema: changePlanSchema, example: { plan_code: 'scale' } },
    responses: {
      202: {
        description:
          'The current period now ends at the change; its invoice (old plan, base fee prorated by time, usage up to the change) is closed after the grace window, and the next period starts at the change on `next_plan`, running to the next anchor (ADR-029).',
        schema: subscriptionResponse,
        example: {
          ...proSubscription,
          current_period_end: T,
          next_plan: { code: 'scale', name: 'Scale', version: 2 },
        },
      },
    },
    problems: [
      'invalid_request',
      'not_found',
      'subscription_terminated',
      'subscription_not_active',
      'plan_change_pending',
      'idempotency_key_reused',
      'payload_too_large',
    ],
  },
  {
    method: 'post',
    path: '/v1/subscriptions/{id}/close-period-now',
    operationId: 'closePeriodNow',
    summary: 'Test mode: end the current period now and invoice it with grace 0',
    tag: 'Subscriptions',
    scope: 'admin',
    requirements: ['FR-SUB-07'],
    service: 'api',
    idempotent: true,
    parameters: [SUBSCRIPTION_PARAM],
    responses: {
      202: {
        description: 'The period is cut at now; its invoice is computed by the worker shortly.',
        schema: subscriptionResponse,
        example: { ...proSubscription, current_period_end: T },
      },
    },
    problems: [
      'invalid_request',
      'not_found',
      'subscription_terminated',
      'subscription_not_active',
      'plan_change_pending',
      'live_mode',
      'idempotency_key_reused',
    ],
  },
  {
    method: 'get',
    path: '/v1/invoices',
    operationId: 'listInvoices',
    summary: 'List invoices, newest first',
    tag: 'Invoices',
    scope: 'admin',
    requirements: [],
    service: 'api',
    parameters: [
      {
        name: 'status',
        in: 'query',
        description: 'Only invoices in this state.',
        required: false,
        schema: z.enum(['draft', 'finalized', 'payment_failed', 'paid', 'voided']),
      },
      {
        name: 'customer',
        in: 'query',
        description: "Only this customer's invoices: its id or `ext:{external_id}`.",
        required: false,
        schema: z.string(),
        example: 'ext:acme-prod',
      },
      {
        name: 'from',
        in: 'query',
        description: 'Periods starting at or after this date or instant (UTC).',
        required: false,
        schema: z.string(),
        example: '2026-01-01',
      },
      {
        name: 'to',
        in: 'query',
        description: 'Periods starting before this date or instant (UTC).',
        required: false,
        schema: z.string(),
        example: '2027-01-01',
      },
      ...PAGE_PARAMS,
    ],
    responses: {
      200: {
        description: 'One page, without lines.',
        schema: invoiceListResponse,
        example: { data: [acmeInvoice], next_cursor: null },
      },
    },
    problems: ['invalid_request'],
  },
  {
    method: 'get',
    path: '/v1/invoices/summary',
    operationId: 'getInvoiceSummary',
    summary: 'Billed totals for a window, the window before it, per plan, and failed payments',
    tag: 'Invoices',
    scope: 'admin',
    requirements: [],
    service: 'api',
    parameters: [
      {
        name: 'from',
        in: 'query',
        description: 'Start (date or instant, UTC); default the first day of the current month.',
        required: false,
        schema: z.string(),
        example: '2026-12-01',
      },
      {
        name: 'to',
        in: 'query',
        description: 'End, exclusive; default now. At most 366 days after `from`.',
        required: false,
        schema: z.string(),
      },
    ],
    responses: {
      200: {
        description: 'Issued invoices only: drafts and voided invoices are not billed.',
        schema: invoiceSummaryResponse,
        example: {
          object: 'invoice_summary',
          from: '2026-12-01T00:00:00.000Z',
          to: T,
          invoice_count: 42,
          billed_cents: 1824055,
          billed: '18240.55',
          previous: {
            from: '2026-11-19T09:58:30.000Z',
            to: '2026-12-01T00:00:00.000Z',
            invoice_count: 37,
            billed_cents: 1628600,
            billed: '16286.00',
          },
          by_plan: [
            {
              plan: { code: 'pro', name: 'Pro' },
              invoice_count: 30,
              billed_cents: 1102000,
              billed: '11020.00',
            },
          ],
          payment_failed: { invoice_count: 3, at_risk_cents: 41200, at_risk: '412.00' },
        },
      },
    },
    problems: ['invalid_request'],
  },
  {
    method: 'get',
    path: '/v1/invoices/{id}',
    operationId: 'getInvoice',
    summary: 'Read an invoice; `?expand=lines` adds its lines with tier breakdowns',
    tag: 'Invoices',
    scope: 'admin',
    requirements: ['FR-INV-02'],
    service: 'api',
    parameters: [
      INVOICE_PARAM,
      {
        name: 'expand',
        in: 'query',
        description:
          'Comma-separated: `lines`. `customer` is accepted too; the customer is always embedded.',
        required: false,
        schema: z.string(),
        example: 'lines',
      },
    ],
    responses: {
      200: {
        description: 'The invoice.',
        schema: invoiceResponse,
        example: { ...acmeInvoice, lines: acmeInvoiceLines },
      },
    },
    problems: ['invalid_request', 'not_found'],
  },
  {
    method: 'get',
    path: '/v1/invoices/{id}/pdf',
    operationId: 'getInvoicePdf',
    summary: 'The invoice as an A4 PDF, with its current status',
    tag: 'Invoices',
    scope: 'admin',
    requirements: ['FR-INV-10'],
    service: 'api',
    parameters: [INVOICE_PARAM],
    responses: {
      200: {
        description: 'A PDF download named after the invoice number.',
        schema: z.string().startsWith('%PDF-'),
        example: '%PDF-1.4',
        contentType: 'application/pdf',
      },
    },
    problems: ['not_found', 'invoice_not_finalized'],
  },
  {
    method: 'get',
    path: '/v1/invoices/{id}/verification',
    operationId: 'verifyInvoice',
    summary: 'Recompute the invoice from the plan version and the raw events',
    tag: 'Invoices',
    scope: 'admin',
    requirements: ['FR-INV-11', 'NFR-COR-03'],
    service: 'api',
    parameters: [INVOICE_PARAM],
    responses: {
      200: {
        description:
          'Per line: the stored and recomputed amounts, and the billed and current quantities. A quantity changed by late events is `explained` by a later adjustment line, or `pending` until the next period closes.',
        schema: invoiceVerificationResponse,
        example: {
          invoice_id: ID,
          matches: true,
          checked_at: T,
          subtotal_cents: { stored: 10270, expected: 10270 },
          total_cents: { stored: 10270, expected: 10270 },
          lines: [
            {
              line_id: LINE_ID,
              position: 1,
              kind: 'base_fee',
              status: 'match',
              stored_amount_cents: 4900,
              expected_amount_cents: 4900,
              billed_quantity: null,
              current_quantity: null,
              explained_by: null,
              detail: 'base fee from the plan version, prorated by time (BR-42)',
            },
            {
              line_id: LINE_ID,
              position: 2,
              kind: 'usage',
              status: 'explained',
              stored_amount_cents: 5370,
              expected_amount_cents: 5370,
              billed_quantity: '21450000',
              current_quantity: '21823333',
              explained_by: ID,
              detail: 'late events billed by a later adjustment line',
            },
          ],
        },
      },
    },
    problems: ['not_found'],
  },
  {
    method: 'get',
    path: '/v1/invoices/{id}/lines/{lineId}/events',
    operationId: 'listLineEvents',
    summary: 'The events behind a usage or late-adjustment line, oldest first',
    tag: 'Invoices',
    scope: 'admin',
    requirements: ['NFR-AUD-01'],
    service: 'api',
    parameters: [
      INVOICE_PARAM,
      {
        name: 'lineId',
        in: 'path',
        description: 'A usage or adjustment line of the invoice.',
        required: true,
        schema: z.uuid(),
        example: LINE_ID,
      },
      ...PAGE_PARAMS,
    ],
    responses: {
      200: {
        description:
          "One page of the events the line's metric matched in the period it bills. `counted` is false for events without a usable value; `ingested_at` after the invoice marks late events.",
        schema: lineEventsResponse,
        example: {
          line_id: LINE_ID,
          metric: { code: 'llm_tokens', aggregation: 'sum' },
          period_start: '2026-11-12T00:00:00.000Z',
          period_end: '2026-12-12T00:00:00.000Z',
          next_cursor: null,
          data: [
            {
              transaction_id: 'evt_01J9Z6',
              timestamp: '2026-11-12T14:02:58.120Z',
              ingested_at: '2026-11-12T14:02:58.410Z',
              counted: true,
              properties: { tokens: 1250, model: 'large' },
            },
          ],
        },
      },
    },
    problems: ['invalid_request', 'not_found'],
  },
  {
    method: 'post',
    path: '/v1/invoices/{id}/void',
    operationId: 'voidInvoice',
    summary: 'Void an unpaid finalized invoice; it keeps its number and its charge is cancelled',
    tag: 'Invoices',
    scope: 'admin',
    requirements: ['FR-INV-09', 'BR-56'],
    service: 'api',
    idempotent: true,
    parameters: [INVOICE_PARAM],
    body: { schema: voidInvoiceSchema, example: { reason: 'Issued to the wrong customer' } },
    responses: {
      200: {
        description: 'The voided invoice.',
        schema: invoiceResponse,
        example: {
          ...acmeInvoice,
          status: 'voided',
          voided_at: T,
          void_reason: 'Issued to the wrong customer',
        },
      },
    },
    problems: [
      'invalid_request',
      'not_found',
      'invoice_not_voidable',
      'idempotency_key_reused',
      'payload_too_large',
    ],
  },
  {
    method: 'get',
    path: '/v1/invoices/{id}/payments',
    operationId: 'listInvoicePayments',
    summary: 'Payment attempts of an invoice: Stripe charges, retries and manual payments',
    tag: 'Invoices',
    scope: 'admin',
    requirements: ['FR-PAY-01', 'FR-PAY-04', 'FR-PAY-05'],
    service: 'api',
    parameters: [INVOICE_PARAM],
    responses: {
      200: {
        description: 'In attempt order.',
        schema: paymentAttemptListResponse,
        example: {
          data: [
            {
              id: '0193b2d1-0000-7000-8000-00000000e001',
              object: 'payment_attempt',
              invoice_id: ID,
              attempt: 1,
              status: 'failed',
              failure_code: 'card_declined',
              stripe_payment_intent_id: 'pi_3Q1a2b3c4d5e6f7g',
              manual: false,
              note: null,
              created_at: T,
              updated_at: T,
            },
            {
              id: '0193b2d1-0000-7000-8000-00000000e002',
              object: 'payment_attempt',
              invoice_id: ID,
              attempt: 2,
              status: 'succeeded',
              failure_code: null,
              stripe_payment_intent_id: null,
              manual: true,
              note: 'Bank transfer 2026-12-14',
              created_at: T,
              updated_at: T,
            },
          ],
          next_cursor: null,
        },
      },
    },
    problems: ['not_found'],
  },
  {
    method: 'post',
    path: '/v1/invoices/{id}/mark-paid',
    operationId: 'markInvoicePaid',
    summary:
      'Mark an unpaid finalized invoice paid outside Stripe (for example, bank transfer); ' +
      'recorded as a manual payment attempt',
    tag: 'Invoices',
    scope: 'admin',
    requirements: ['FR-PAY-05'],
    service: 'api',
    idempotent: true,
    parameters: [INVOICE_PARAM],
    body: { schema: markInvoicePaidSchema, example: { note: 'Bank transfer 2026-12-14' } },
    responses: {
      200: {
        description: 'The paid invoice.',
        schema: invoiceResponse,
        example: { ...acmeInvoice, status: 'paid', paid_at: T },
      },
    },
    problems: [
      'invalid_request',
      'not_found',
      'invoice_not_payable',
      'idempotency_key_reused',
      'payload_too_large',
    ],
  },
  {
    method: 'post',
    path: '/v1/invoices/{id}/credit-notes',
    operationId: 'createCreditNote',
    summary: 'Issue a credit note of at most the total minus earlier credit notes',
    tag: 'Invoices',
    scope: 'admin',
    requirements: ['FR-INV-08', 'BR-55'],
    service: 'api',
    idempotent: true,
    parameters: [INVOICE_PARAM],
    body: {
      schema: createCreditNoteSchema,
      example: { amount_cents: 2500, reason: 'Service outage on 3 December' },
    },
    responses: {
      201: {
        description: 'The credit note. A paid invoice gets no refund in v1; this is the record.',
        schema: creditNoteResponse,
        example: {
          id: ID,
          number: 'ACME-CN-2026-000003',
          invoice_id: ID,
          amount_cents: 2500,
          amount: '25.00',
          reason: 'Service outage on 3 December',
          created_at: T,
        },
      },
    },
    problems: [
      'invalid_request',
      'not_found',
      'invoice_not_creditable',
      'credit_exceeds_invoice',
      'idempotency_key_reused',
      'payload_too_large',
    ],
  },
  {
    method: 'post',
    path: '/v1/webhook-endpoints',
    operationId: 'createWebhookEndpoint',
    summary: 'Register an HTTPS endpoint for chosen event types; the signing secret is shown once',
    tag: 'Webhooks',
    scope: 'admin',
    requirements: ['FR-WHK-01', 'FR-WHK-02', 'FR-WHK-03'],
    service: 'api',
    idempotent: true,
    body: {
      schema: createWebhookEndpointSchema,
      example: { url: ENDPOINT.url, event_types: ENDPOINT.event_types },
    },
    responses: {
      201: {
        description: 'The endpoint, with its `whsec_` secret. Store it: it is not shown again.',
        schema: createdWebhookEndpointResponse,
        example: { ...ENDPOINT, secret: SECRET },
      },
    },
    problems: ['invalid_request', 'idempotency_key_reused', 'payload_too_large'],
  },
  {
    method: 'get',
    path: '/v1/webhook-endpoints',
    operationId: 'listWebhookEndpoints',
    summary: 'List the endpoints (secrets are never listed)',
    tag: 'Webhooks',
    scope: 'admin',
    requirements: ['FR-WHK-01'],
    service: 'api',
    responses: {
      200: {
        description: 'Every endpoint of the tenant, oldest first.',
        schema: webhookEndpointListResponse,
        example: { data: [ENDPOINT], next_cursor: null },
      },
    },
    problems: [],
  },
  {
    method: 'patch',
    path: '/v1/webhook-endpoints/{id}',
    operationId: 'updateWebhookEndpoint',
    summary: 'Change the URL or event types, or enable / disable the endpoint',
    tag: 'Webhooks',
    scope: 'admin',
    requirements: ['FR-WHK-01'],
    service: 'api',
    parameters: [ENDPOINT_PARAM],
    body: {
      schema: updateWebhookEndpointSchema,
      example: { event_types: ['invoice.finalized', 'invoice.paid', 'invoice.payment_failed'] },
    },
    responses: {
      200: {
        description: 'The updated endpoint.',
        schema: webhookEndpointResponse,
        example: {
          ...ENDPOINT,
          event_types: ['invoice.finalized', 'invoice.paid', 'invoice.payment_failed'],
        },
      },
    },
    problems: ['invalid_request', 'not_found', 'payload_too_large'],
  },
  {
    method: 'delete',
    path: '/v1/webhook-endpoints/{id}',
    operationId: 'deleteWebhookEndpoint',
    summary: 'Delete the endpoint; its delivery log is kept and its pending deliveries stop',
    tag: 'Webhooks',
    scope: 'admin',
    requirements: ['FR-WHK-01'],
    service: 'api',
    parameters: [ENDPOINT_PARAM],
    responses: {
      200: {
        description: 'Deleted.',
        schema: deletedResponse,
        example: { id: ENDPOINT.id, object: 'webhook_endpoint', deleted: true },
      },
    },
    problems: ['not_found'],
  },
  {
    method: 'post',
    path: '/v1/webhook-endpoints/{id}/rotate-secret',
    operationId: 'rotateWebhookSecret',
    summary: 'New signing secret; the previous one keeps signing for 24 h',
    tag: 'Webhooks',
    scope: 'admin',
    requirements: ['ADR-008'],
    service: 'api',
    idempotent: true,
    parameters: [ENDPOINT_PARAM],
    responses: {
      200: {
        description:
          'The new secret, shown once. Until the expiry both secrets sign every delivery.',
        schema: rotatedSecretResponse,
        example: {
          id: ENDPOINT.id,
          object: 'webhook_endpoint',
          secret: SECRET,
          previous_secret_expires_at: '2026-12-13T14:03:00.000Z',
        },
      },
    },
    problems: ['not_found', 'idempotency_key_reused'],
  },
  {
    method: 'post',
    path: '/v1/webhook-endpoints/{id}/test',
    operationId: 'testWebhookEndpoint',
    summary: 'Send a signed `ping` message to the endpoint',
    tag: 'Webhooks',
    scope: 'admin',
    requirements: [],
    service: 'api',
    idempotent: true,
    parameters: [ENDPOINT_PARAM],
    responses: {
      200: {
        description: 'The ping is queued; follow it in the delivery log.',
        schema: webhookTestResponse,
        example: {
          message_id: '0193b2d1-0000-7000-8000-00000000c001',
          type: 'ping',
          delivery_id: '0193b2d1-0000-7000-8000-00000000d001',
        },
      },
    },
    problems: ['not_found', 'endpoint_disabled', 'idempotency_key_reused'],
  },
  {
    method: 'get',
    path: '/v1/webhook-deliveries',
    operationId: 'listWebhookDeliveries',
    summary: 'The delivery log, newest first; `?status=dead_lettered` is the dead-letter list',
    tag: 'Webhooks',
    scope: 'admin',
    requirements: ['FR-WHK-05', 'FR-WHK-06'],
    service: 'api',
    parameters: [
      {
        name: 'status',
        in: 'query',
        description: 'Only deliveries in this state.',
        required: false,
        schema: z.enum(['pending', 'retrying', 'delivered', 'dead_lettered', 'endpoint_disabled']),
        example: 'dead_lettered',
      },
      {
        name: 'endpoint',
        in: 'query',
        description: 'Only deliveries to this endpoint id.',
        required: false,
        schema: z.uuid(),
      },
      ...PAGE_PARAMS,
    ],
    responses: {
      200: {
        description: 'Deliveries with the request body and every attempt.',
        schema: webhookDeliveryListResponse,
        example: { data: [DELIVERY], next_cursor: null },
      },
    },
    problems: ['invalid_request'],
  },
  {
    method: 'post',
    path: '/v1/webhook-deliveries/{id}/redeliver',
    operationId: 'redeliverWebhook',
    summary: 'Send a delivery again now; its attempt count is kept for the log',
    tag: 'Webhooks',
    scope: 'admin',
    requirements: ['FR-WHK-06'],
    service: 'api',
    idempotent: true,
    parameters: [
      {
        name: 'id',
        in: 'path',
        description: 'The delivery id.',
        required: true,
        schema: z.uuid(),
        example: DELIVERY.id,
      },
    ],
    responses: {
      200: {
        description: 'The delivery, pending again.',
        schema: webhookDeliveryResponse,
        example: { ...DELIVERY, status: 'pending', next_attempt_at: T },
      },
    },
    problems: ['not_found', 'endpoint_disabled', 'idempotency_key_reused'],
  },
  {
    method: 'post',
    path: '/v1/api-keys',
    operationId: 'createApiKey',
    summary: 'Create an API key; the full key is in this response only',
    tag: 'API keys',
    scope: 'session',
    requirements: ['FR-TEN-03', 'FR-TEN-04', 'NFR-SEC-02'],
    service: 'api',
    idempotent: true,
    body: {
      schema: createApiKeySchema,
      example: { name: 'Production ingest', scope: 'ingest' },
    },
    responses: {
      201: {
        description: 'Store `key` now: only its SHA-256 is kept.',
        schema: createdApiKeyResponse,
        example: { ...API_KEY_EXAMPLE, last_used_at: null, created_at: T, key: FULL_KEY },
      },
    },
    problems: ['invalid_request', 'idempotency_key_reused', 'payload_too_large'],
  },
  {
    method: 'get',
    path: '/v1/api-keys',
    operationId: 'listApiKeys',
    summary: 'API keys of the tenant, newest first, revoked ones included',
    tag: 'API keys',
    scope: 'session',
    requirements: ['FR-TEN-03'],
    service: 'api',
    responses: {
      200: {
        description: 'Keys without their secret part.',
        schema: apiKeyListResponse,
        example: { data: [API_KEY_EXAMPLE], next_cursor: null },
      },
    },
    problems: [],
  },
  {
    method: 'post',
    path: '/v1/api-keys/{id}/revoke',
    operationId: 'revokeApiKey',
    summary: 'Revoke a key: refused everywhere within 10 seconds',
    tag: 'API keys',
    scope: 'session',
    requirements: ['FR-TEN-03'],
    service: 'api',
    idempotent: true,
    parameters: [KEY_PARAM],
    responses: {
      200: {
        description: 'The revoked key. Revoking twice is a no-op.',
        schema: apiKeyResponse,
        example: { ...API_KEY_EXAMPLE, status: 'revoked', revoked_at: T },
      },
    },
    problems: ['invalid_request', 'not_found', 'idempotency_key_reused'],
  },
  {
    method: 'post',
    path: '/v1/api-keys/{id}/rotate',
    operationId: 'rotateApiKey',
    summary: 'Replace a key; the old one keeps working for the overlap',
    tag: 'API keys',
    scope: 'session',
    requirements: ['FR-TEN-05'],
    service: 'api',
    idempotent: true,
    parameters: [KEY_PARAM],
    body: { schema: rotateApiKeySchema, example: { overlap_hours: 24 } },
    responses: {
      201: {
        description: 'The new key (full key shown once) and the old one with its expiry.',
        schema: rotatedApiKeyResponse,
        example: {
          key: {
            ...API_KEY_EXAMPLE,
            id: '0193b2c4-0000-7000-8000-0000000000b2',
            last_used_at: null,
            created_at: T,
            key: FULL_KEY,
          },
          previous: {
            ...API_KEY_EXAMPLE,
            status: 'expiring',
            expires_at: '2026-12-13T14:03:00.000Z',
          },
        },
      },
    },
    problems: [
      'invalid_request',
      'not_found',
      'api_key_revoked',
      'idempotency_key_reused',
      'payload_too_large',
    ],
  },
  {
    method: 'get',
    path: '/v1/audit-log',
    operationId: 'listAuditLog',
    summary: 'The append-only audit log of the tenant, newest first',
    tag: 'Audit',
    scope: 'admin',
    requirements: ['FR-AUD-01', 'FR-AUD-02'],
    service: 'api',
    parameters: [
      {
        name: 'target_type',
        in: 'query',
        description: 'Only entries about this kind of object, e.g. `invoice`.',
        required: false,
        schema: z.string().min(1).max(64),
        example: 'invoice',
      },
      {
        name: 'target_id',
        in: 'query',
        description: 'Only entries about this object id; usually with `target_type`.',
        required: false,
        schema: z.string().min(1).max(255),
      },
      ...PAGE_PARAMS,
    ],
    responses: {
      200: {
        description: 'Who changed what, with the before and after views.',
        schema: auditLogListResponse,
        example: {
          data: [
            {
              id: '4182',
              object: 'audit_entry',
              actor: { type: 'user', id: '0193b2c4-0000-7000-8000-0000000000c1' },
              action: 'invoice.voided',
              target: { type: 'invoice', id: '0193b2c4-0000-7000-8000-0000000000d1' },
              before: { status: 'open' },
              after: { status: 'void', reason: 'Duplicate of INV-0041' },
              request_id: 'req_01JF0Q7K2M',
              created_at: T,
            },
          ],
          next_cursor: null,
        },
      },
    },
    problems: ['invalid_request'],
  },
  {
    method: 'post',
    path: '/v1/auth/signup',
    operationId: 'signup',
    summary: 'Create a tenant and its first admin, and sign in',
    tag: 'Dashboard',
    scope: 'public',
    requirements: ['FR-TEN-01', 'NFR-SEC-03'],
    service: 'api',
    body: {
      schema: signupSchema,
      example: {
        company_name: 'Acme Robotics',
        email: 'karim@acme.example',
        password: 'correct horse battery staple',
      },
    },
    responses: {
      201: {
        description: 'Signed in: `Set-Cookie: ml_session=…; HttpOnly; Secure; SameSite=Lax`.',
        schema: sessionResponse,
        example: SESSION_EXAMPLE,
      },
    },
    problems: [
      'invalid_request',
      'email_taken',
      'invoice_prefix_taken',
      'rate_limited',
      'payload_too_large',
      'internal_error',
    ],
  },
  {
    method: 'post',
    path: '/v1/auth/login',
    operationId: 'login',
    summary: 'Sign in to the dashboard',
    tag: 'Dashboard',
    scope: 'public',
    requirements: ['FR-TEN-02', 'NFR-SEC-08'],
    service: 'api',
    body: {
      schema: loginSchema,
      example: { email: 'karim@acme.example', password: 'correct horse battery staple' },
    },
    responses: {
      200: {
        description:
          'Signed in. The session ends after 30 minutes without requests, and after 12 hours.',
        schema: sessionResponse,
        example: SESSION_EXAMPLE,
      },
    },
    problems: [
      'invalid_request',
      'invalid_credentials',
      'login_locked',
      'rate_limited',
      'payload_too_large',
      'internal_error',
    ],
  },
  {
    method: 'post',
    path: '/v1/auth/logout',
    operationId: 'logout',
    summary: 'End the dashboard session',
    tag: 'Dashboard',
    scope: 'session',
    requirements: ['FR-TEN-02'],
    service: 'api',
    responses: {
      200: {
        description: 'The session is deleted and its cookie cleared.',
        schema: loggedOutResponse,
        example: { status: 'logged_out' },
      },
    },
    problems: ['invalid_request'],
  },
  {
    method: 'get',
    path: '/v1/auth/session',
    operationId: 'currentSession',
    summary: 'Who is signed in, the tenant, and the CSRF token for writes',
    tag: 'Dashboard',
    scope: 'session',
    requirements: ['FR-TEN-02'],
    service: 'api',
    responses: {
      200: { description: 'The session.', schema: sessionResponse, example: SESSION_EXAMPLE },
    },
    problems: [],
  },
  {
    method: 'post',
    path: '/v1/stripe/webhook',
    operationId: 'receiveStripeWebhook',
    summary: "Stripe's webhook: verified, stored once, processed by the worker",
    tag: 'Payments',
    scope: 'public',
    requirements: ['FR-PAY-02', 'NFR-SEC-05'],
    service: 'api',
    parameters: [
      {
        name: 'Stripe-Signature',
        in: 'header',
        description:
          'Checked over the raw body with STRIPE_WEBHOOK_SECRET, 300 s tolerance (LLD 5 §A.3).',
        required: true,
        schema: z.string(),
        example: 't=1765548180,v1=5257a869e7ecebeda32affa62cdca3fa51cad7e77a0e56ff536d0ce8e108d8bd',
      },
    ],
    body: {
      schema: z.looseObject({ id: z.string(), type: z.string(), data: z.looseObject({}) }),
      example: {
        id: 'evt_1Q2w3e4r5t6y7u8i',
        object: 'event',
        type: 'payment_intent.succeeded',
        data: { object: { id: 'pi_3Q1a2b3c4d5e6f7g', object: 'payment_intent' } },
      },
    },
    responses: {
      200: {
        description:
          'Stored (or already stored). The object is fetched from Stripe before anything changes.',
        schema: stripeWebhookResponse,
        example: { received: true },
      },
    },
    problems: ['invalid_signature', 'payload_too_large', 'internal_error'],
  },
  {
    method: 'get',
    path: '/health/live',
    operationId: 'live',
    summary: 'Liveness',
    tag: 'Health',
    scope: 'public',
    requirements: [],
    service: 'api',
    responses: {
      200: { description: 'The process is up.', schema: healthResponse, example: { status: 'ok' } },
    },
    problems: [],
  },
  {
    method: 'get',
    path: '/health/ready',
    operationId: 'ready',
    summary: 'Readiness: PostgreSQL, ClickHouse, Redis and Redpanda answer',
    tag: 'Health',
    scope: 'public',
    requirements: [],
    service: 'api',
    responses: {
      200: { description: 'Ready.', schema: healthResponse, example: { status: 'ready' } },
      503: {
        description: 'A dependency does not answer.',
        schema: healthResponse,
        example: { status: 'unavailable' },
      },
    },
    problems: [],
  },
];

type JsonSchema = Record<string, unknown>;

/** Response bodies used by several operations live once under components.schemas. */
const COMPONENTS = new Map<z.ZodType, string>([
  [problemResponse, 'Problem'],
  [ingestResponse, 'IngestResponse'],
  [eventLookupResponse, 'EventLookup'],
  [metricResponse, 'Metric'],
  [metricListResponse, 'MetricList'],
  [metricPreviewResponse, 'MetricPreview'],
  [planResponse, 'Plan'],
  [planListResponse, 'PlanList'],
  [pricingPreviewResponse, 'PricingPreview'],
  [usageDailyResponse, 'UsageDaily'],
  [usageBreakdownResponse, 'UsageBreakdown'],
  [customerResponse, 'Customer'],
  [subscriptionResponse, 'Subscription'],
  [customerListResponse, 'CustomerList'],
  [healthResponse, 'Health'],
]);

function responseSchema(schema: z.ZodType): JsonSchema {
  const name = COMPONENTS.get(schema);
  return name === undefined
    ? jsonSchema(schema, 'output')
    : { $ref: `#/components/schemas/${name}` };
}

function jsonSchema(schema: z.ZodType, io: 'input' | 'output'): JsonSchema {
  // The document declares its own dialect, so each schema's $schema line is dropped.
  const generated: JsonSchema = { ...z.toJSONSchema(schema, { io, unrepresentable: 'any' }) };
  delete generated['$schema'];
  return generated;
}

const ERRORS: Record<string, { status: number; title: string }> = {
  ...INGEST_ERRORS,
  ...API_ERRORS,
};

function problemExample(code: string): JsonSchema {
  const known = ERRORS[code] ?? { status: 422, title: 'Request cannot be processed' };
  return {
    type: `${ERROR_TYPE}${code}`,
    title: known.title,
    status: known.status,
    code,
    request_id: 'req_7c1e2b9d',
  };
}

function problemsOf(operation: Operation): Record<string, unknown> {
  const codes = [
    ...operation.problems,
    ...(operation.scope === 'public' ? [] : ['unauthorized', 'rate_limited']),
    ...(operation.scope === 'admin' ? ['insufficient_scope', 'csrf_failed'] : []),
    ...(operation.scope === 'session' ? ['session_required', 'csrf_failed'] : []),
    ...(operation.scope === 'public' ? [] : ['internal_error']),
  ];
  const byStatus = new Map<number, string[]>();
  for (const code of codes) {
    const status = ERRORS[code]?.status ?? 422;
    byStatus.set(status, [...(byStatus.get(status) ?? []), code]);
  }
  const responses: Record<string, unknown> = {};
  for (const [status, list] of [...byStatus.entries()].sort(([a], [b]) => a - b)) {
    responses[String(status)] = {
      description: `Problem: ${list.map((c) => `\`${c}\``).join(', ')}`,
      ...(status === 429 ? { headers: { 'Retry-After': { schema: { type: 'integer' } } } } : {}),
      content: {
        'application/problem+json': {
          schema: { $ref: '#/components/schemas/Problem' },
          examples: Object.fromEntries(list.map((c) => [c, { value: problemExample(c) }])),
        },
      },
    };
  }
  return responses;
}

function operationObject(operation: Operation): JsonSchema {
  const parameters = [
    ...(operation.parameters ?? []).map((p) => ({
      name: p.name,
      in: p.in,
      description: p.description,
      required: p.required,
      schema: jsonSchema(p.schema, 'input'),
      ...(p.example === undefined ? {} : { example: p.example }),
    })),
    ...(operation.idempotent === true
      ? [
          {
            name: 'Idempotency-Key',
            in: 'header',
            description: 'Kept 24 h; the same key with another body is 422 idempotency_key_reused.',
            required: false,
            schema: { type: 'string', maxLength: 255 },
          },
        ]
      : []),
  ];
  const responses: Record<string, unknown> = {};
  for (const [status, response] of Object.entries(operation.responses)) {
    responses[status] = {
      description: response.description,
      content:
        response.contentType === undefined
          ? {
              'application/json': {
                schema: responseSchema(response.schema),
                example: response.example,
              },
            }
          : { [response.contentType]: { schema: { type: 'string', format: 'binary' } } },
    };
  }
  return {
    operationId: operation.operationId,
    summary: operation.summary,
    tags: [operation.tag],
    ...(operation.requirements.length > 0
      ? { description: `Requirements: ${operation.requirements.join(', ')}.` }
      : {}),
    security:
      operation.scope === 'public'
        ? []
        : operation.scope === 'admin'
          ? [{ adminKey: [] }, { sessionCookie: [] }]
          : operation.scope === 'session'
            ? [{ sessionCookie: [] }]
            : [{ ingestKey: [] }],
    ...(parameters.length > 0 ? { parameters } : {}),
    ...(operation.body === undefined
      ? {}
      : {
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: jsonSchema(operation.body.schema, 'input'),
                example: operation.body.example,
              },
            },
          },
        }),
    responses: { ...responses, ...problemsOf(operation) },
  };
}

export function buildOpenApi(): JsonSchema {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const operation of OPERATIONS) {
    paths[operation.path] = {
      ...paths[operation.path],
      [operation.method]: operationObject(operation),
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Meterline API',
      version: '1.0.0',
      description:
        'Usage-based billing: ingest usage events, meter them, price them against plans. Prices and quantities are decimal strings; amounts are integer cents plus a formatted string (LLD 6 §1). Errors are RFC 9457 Problem Details.',
    },
    servers: [{ url: 'https://api.meterline.ibrahimhamdani.dev' }],
    tags: [
      { name: 'Ingestion' },
      { name: 'Usage' },
      { name: 'Catalog' },
      { name: 'Webhooks' },
      { name: 'Dashboard' },
      { name: 'API keys' },
      { name: 'Audit' },
      { name: 'Health' },
    ],
    paths,
    components: {
      securitySchemes: {
        adminKey: {
          type: 'http',
          scheme: 'bearer',
          description: 'An `ml_admin_…` key: management API.',
        },
        ingestKey: {
          type: 'http',
          scheme: 'bearer',
          description: 'An `ml_ingest_…` key: POST /v1/events* only.',
        },
        sessionCookie: {
          type: 'apiKey',
          in: 'cookie',
          name: 'ml_session',
          description:
            'The dashboard session (POST /v1/auth/login). Writes also send its CSRF token as `X-CSRF-Token`.',
        },
      },
      schemas: Object.fromEntries(
        [...COMPONENTS].map(([schema, name]) => [name, jsonSchema(schema, 'output')]),
      ),
    },
  };
}

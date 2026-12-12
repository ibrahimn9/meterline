/**
 * Response shapes, taken from the API's own contract (packages/contracts) as types only: nothing
 * of zod reaches the bundle, and a contract change that breaks a screen fails the typecheck.
 */
import type { responses } from '@meterline/contracts';

type Out<T extends { _zod: { output: unknown } }> = T['_zod']['output'];

export type Problem = Out<typeof responses.problemResponse>;
export type Session = Out<typeof responses.sessionResponse>;
export type Customer = Out<typeof responses.customerReadResponse>;
export type CustomerPage = Out<typeof responses.customerListResponse>;
export type Subscription = Out<typeof responses.subscriptionResponse>;
export type CustomerUsage = Out<typeof responses.customerUsageResponse>;
export type UpcomingInvoice = Out<typeof responses.upcomingInvoiceResponse>;
export type UsageDaily = Out<typeof responses.usageDailyResponse>;
export type Invoice = Out<typeof responses.invoiceResponse>;
export type InvoiceLine = Out<typeof responses.invoiceLineResponse>;
export type InvoicePage = Out<typeof responses.invoiceListResponse>;
export type InvoiceSummary = Out<typeof responses.invoiceSummaryResponse>;
export type Verification = Out<typeof responses.invoiceVerificationResponse>;
export type PaymentAttempts = Out<typeof responses.paymentAttemptListResponse>;
export type LineEvents = Out<typeof responses.lineEventsResponse>;
export type CreditNote = Out<typeof responses.creditNoteResponse>;
export type Metric = Out<typeof responses.metricResponse>;
export type MetricPage = Out<typeof responses.metricListResponse>;
export type MetricPreview = Out<typeof responses.metricPreviewResponse>;
export type Plan = Out<typeof responses.planResponse>;
export type PlanPage = Out<typeof responses.planListResponse>;
export type PricingPreview = Out<typeof responses.pricingPreviewResponse>;
export type EventLookup = Out<typeof responses.eventLookupResponse>;
export type IngestionStats = Out<typeof responses.ingestionStatsResponse>;
export type Rejections = Out<typeof responses.ingestRejectionListResponse>;
export type ApiKey = Out<typeof responses.apiKeyResponse>;
export type ApiKeyPage = Out<typeof responses.apiKeyListResponse>;
export type CreatedApiKey = Out<typeof responses.createdApiKeyResponse>;
export type RotatedApiKey = Out<typeof responses.rotatedApiKeyResponse>;
export type WebhookEndpoint = Out<typeof responses.webhookEndpointResponse>;
export type WebhookEndpointPage = Out<typeof responses.webhookEndpointListResponse>;
export type CreatedWebhookEndpoint = Out<typeof responses.createdWebhookEndpointResponse>;
export type RotatedSecret = Out<typeof responses.rotatedSecretResponse>;
export type WebhookDelivery = Out<typeof responses.webhookDeliveryResponse>;
export type WebhookDeliveryPage = Out<typeof responses.webhookDeliveryListResponse>;
export type AuditPage = Out<typeof responses.auditLogListResponse>;
export type AuditEntry = Out<typeof responses.auditEntryResponse>;
export type PaymentMethodSetup = Out<typeof responses.paymentMethodSetupResponse>;

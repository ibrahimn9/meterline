/**
 * Management API contract: outgoing webhook endpoints (LLD 6 §2 "Webhooks, keys, tenant, audit",
 * FR-WHK-01/02, ADR-008). The URL is checked again on the server: it must resolve outside the
 * ranges the egress proxy denies (LLD 5 §B.5).
 */
import { z } from 'zod';

import { WEBHOOK_EVENT_TYPES } from './webhooks.ts';

const url = z.url({ protocol: /^https$/, error: 'must be an https:// URL' }).max(2048);
const eventTypes = z
  .array(z.enum(WEBHOOK_EVENT_TYPES))
  .min(1)
  .max(WEBHOOK_EVENT_TYPES.length)
  .transform((types) => [...new Set(types)]);

export const createWebhookEndpointSchema = z
  .strictObject({ url, event_types: eventTypes })
  .transform((value) => ({ url: value.url, eventTypes: value.event_types }));

/** `enabled: true` re-enables an endpoint disabled by a 410, by health or by hand. */
export const updateWebhookEndpointSchema = z
  .strictObject({
    url: url.optional(),
    event_types: eventTypes.optional(),
    enabled: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'give at least one field to change')
  .transform((value) => ({
    ...(value.url === undefined ? {} : { url: value.url }),
    ...(value.event_types === undefined ? {} : { eventTypes: value.event_types }),
    ...(value.enabled === undefined
      ? {}
      : { status: value.enabled ? ('enabled' as const) : ('disabled' as const) }),
  }));

export type CreateWebhookEndpointRequest = z.output<typeof createWebhookEndpointSchema>;
export type UpdateWebhookEndpointRequest = z.output<typeof updateWebhookEndpointSchema>;

/**
 * The oldest event timestamp ingest accepts for a customer (LLD 3 §2.3, BR-12, BR-50): events
 * before it belong to a period that is already closed and are rejected as invalid_timestamp.
 */
import { previousPeriod } from './periods.ts';
import type { SubscriptionPeriods } from './periods.ts';

const HOUR_MS = 3_600_000;
/** Without a live subscription, usage stays visible but is not billed until one exists. */
const UNSUBSCRIBED_WINDOW_MS = 35 * 24 * HOUR_MS;

export interface AcceptFromInput {
  now: number;
  /** The customer's live subscription, if any. */
  subscription: SubscriptionPeriods | null;
  /** tenants.grace_hours (0–72). */
  graceHours: number;
}

export function acceptFrom({ now, subscription, graceHours }: AcceptFromInput): number {
  if (subscription === null) return now - UNSUBSCRIBED_WINDOW_MS;
  const prev = previousPeriod(subscription);
  if (prev !== null && now < prev.end + graceHours * HOUR_MS) return prev.start;
  return subscription.currentPeriodStart;
}

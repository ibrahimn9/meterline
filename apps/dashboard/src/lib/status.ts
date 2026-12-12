/**
 * The single source of status presentation (UI/UX 5, status badge): every status is icon + label
 * + tint, so "paid" looks the same on every page. Finalized stays untinted on purpose.
 */
export type Tone = 'success' | 'danger' | 'warning' | 'neutral' | 'outline';
export type StatusIcon =
  'circle-check' | 'circle-x' | 'clock' | 'triangle-alert' | 'circle-dashed' | 'ban' | 'file-text';

export interface StatusView {
  label: string;
  tone: Tone;
  icon: StatusIcon;
}

const VIEWS = {
  invoice: {
    draft: { label: 'Draft', tone: 'neutral', icon: 'circle-dashed' },
    finalized: { label: 'Finalized', tone: 'outline', icon: 'file-text' },
    payment_failed: { label: 'Payment failed', tone: 'danger', icon: 'circle-x' },
    paid: { label: 'Paid', tone: 'success', icon: 'circle-check' },
    voided: { label: 'Voided', tone: 'neutral', icon: 'ban' },
  },
  customer: {
    active: { label: 'Active', tone: 'success', icon: 'circle-check' },
    archived: { label: 'Archived', tone: 'neutral', icon: 'ban' },
  },
  subscription: {
    pending: { label: 'Starts later', tone: 'neutral', icon: 'clock' },
    active: { label: 'Active', tone: 'success', icon: 'circle-check' },
    terminating: { label: 'Ends at period end', tone: 'warning', icon: 'clock' },
    terminated: { label: 'Terminated', tone: 'neutral', icon: 'ban' },
  },
  payment: {
    pending: { label: 'Pending', tone: 'warning', icon: 'clock' },
    requires_action: { label: 'Requires action', tone: 'warning', icon: 'triangle-alert' },
    succeeded: { label: 'Succeeded', tone: 'success', icon: 'circle-check' },
    failed: { label: 'Failed', tone: 'danger', icon: 'circle-x' },
  },
  delivery: {
    pending: { label: 'Pending', tone: 'warning', icon: 'clock' },
    retrying: { label: 'Retrying', tone: 'warning', icon: 'clock' },
    delivered: { label: 'Delivered', tone: 'success', icon: 'circle-check' },
    dead_lettered: { label: 'Dead-lettered', tone: 'danger', icon: 'circle-x' },
    endpoint_disabled: { label: 'Endpoint disabled', tone: 'neutral', icon: 'ban' },
  },
  endpoint: {
    enabled: { label: 'Enabled', tone: 'success', icon: 'circle-check' },
    disabled: { label: 'Disabled', tone: 'neutral', icon: 'ban' },
  },
  apiKey: {
    active: { label: 'Active', tone: 'success', icon: 'circle-check' },
    expiring: { label: 'Expiring', tone: 'warning', icon: 'clock' },
    expired: { label: 'Expired', tone: 'neutral', icon: 'ban' },
    revoked: { label: 'Revoked', tone: 'neutral', icon: 'ban' },
  },
  event: {
    counted: { label: 'Counted', tone: 'success', icon: 'circle-check' },
    duplicate: { label: 'Duplicate', tone: 'neutral', icon: 'circle-dashed' },
    rejected: { label: 'Rejected', tone: 'danger', icon: 'circle-x' },
    pending: { label: 'Pending', tone: 'warning', icon: 'clock' },
    not_found: { label: 'Not found', tone: 'neutral', icon: 'circle-dashed' },
  },
  verification: {
    match: { label: 'Matches', tone: 'success', icon: 'circle-check' },
    explained: { label: 'Explained', tone: 'success', icon: 'circle-check' },
    pending: { label: 'Pending', tone: 'warning', icon: 'clock' },
    mismatch: { label: 'Mismatch', tone: 'danger', icon: 'circle-x' },
  },
} as const satisfies Record<string, Record<string, StatusView>>;

export type Entity = keyof typeof VIEWS;

export function statusView<E extends Entity>(
  entity: E,
  status: keyof (typeof VIEWS)[E],
): StatusView {
  return VIEWS[entity][status] as StatusView;
}

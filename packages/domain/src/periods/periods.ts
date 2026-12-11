/**
 * Monthly billing periods anchored on a day of the month (LLD 4 §3.1, BR-40, BR-41).
 * Instants are epoch milliseconds in UTC; a period is the half-open interval [start, end).
 */
export interface Period {
  start: number;
  end: number;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

/** 00:00:00Z on the anchor day of the given month, or its last day if shorter (31st → 28/29/30). */
function anchorIn(year: number, month: number, anchorDay: number): number {
  return Date.UTC(year, month, Math.min(anchorDay, daysInMonth(year, month)));
}

/** The anchor in the month after d's month. Date.UTC rolls month 12 over into January. */
export function nextAnchor(d: number, anchorDay: number): number {
  const date = new Date(d);
  const next = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
  return anchorIn(next.getUTCFullYear(), next.getUTCMonth(), anchorDay);
}

export function periodContaining(anchorDay: number, t: number): Period {
  const date = new Date(t);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const thisMonth = anchorIn(year, month, anchorDay);
  const start = thisMonth <= t ? thisMonth : anchorIn(year, month - 1, anchorDay);
  return { start, end: nextAnchor(start, anchorDay) };
}

export interface SubscriptionPeriods {
  startedAt: number;
  anchorDay: number;
  currentPeriodStart: number;
}

/**
 * The period before the current one, or null during the first period. The first period starts at
 * the exact started_at instant (LLD 4 §3.1), so the period that ends at currentPeriodStart is
 * clipped to it.
 */
export function previousPeriod(sub: SubscriptionPeriods): Period | null {
  if (sub.currentPeriodStart <= sub.startedAt) return null;
  const p = periodContaining(sub.anchorDay, sub.currentPeriodStart - 1);
  return { start: Math.max(p.start, sub.startedAt), end: sub.currentPeriodStart };
}

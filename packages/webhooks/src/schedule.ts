/**
 * The Standard Webhooks retry schedule (ADR-008, LLD 5 §B.4): `SCHEDULE[n]` is the wait before
 * attempt n + 1, so attempt 1 runs at once and attempt 10 is the last before dead-letter.
 */
export const SCHEDULE_MS = [
  0,
  5_000,
  5 * 60_000,
  30 * 60_000,
  2 * 3_600_000,
  5 * 3_600_000,
  10 * 3_600_000,
  14 * 3_600_000,
  20 * 3_600_000,
  24 * 3_600_000,
] as const;

export const MAX_ATTEMPTS = SCHEDULE_MS.length;
const JITTER = 0.1;

/**
 * The wait before the next attempt after `attemptsMade` failed ones, or null when the delivery is
 * dead-lettered. ±10% jitter; a receiver's `Retry-After` wins when it asks for longer.
 * `random` is in [0, 1).
 */
export function nextAttemptDelayMs(
  attemptsMade: number,
  random: number,
  retryAfterMs: number | null = null,
): number | null {
  if (attemptsMade >= MAX_ATTEMPTS) return null;
  const base = SCHEDULE_MS[Math.max(attemptsMade, 0)] ?? 0;
  const jittered = Math.round(base * (1 + JITTER * (2 * random - 1)));
  return retryAfterMs !== null && retryAfterMs > jittered ? retryAfterMs : jittered;
}

/** `Retry-After` as seconds or an HTTP date, in milliseconds from `nowMs`; null when unusable. */
export function parseRetryAfter(value: string | undefined, nowMs: number): number | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? null : Math.max(at - nowMs, 0);
}

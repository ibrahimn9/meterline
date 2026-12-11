/**
 * LLD 3 §3.1: after a failed batch, wait 100 ms, then twice as long after each further failure,
 * at most 5 s, before the batch is polled again. A success resets it.
 */
export interface Backoff {
  /** The wait before the next attempt, counting this failure. */
  failed(): number;
  succeeded(): void;
}

export function createBackoff({ initialMs = 100, maxMs = 5000 } = {}): Backoff {
  let failures = 0;
  return {
    failed() {
      failures += 1;
      return Math.min(initialMs * 2 ** Math.min(failures - 1, 30), maxMs);
    },
    succeeded() {
      failures = 0;
    },
  };
}

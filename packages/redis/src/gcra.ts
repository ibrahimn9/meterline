/**
 * Generic cell rate algorithm (LLD 3 §2.2), in microseconds. A tenant may send `burst` events at
 * once and `ratePerSecond` events per second after that. `tat` is the theoretical arrival time:
 * when the tenant's allowance would be fully used up at the sustained rate.
 *
 * A request costing more than `burst` (a batch larger than the tenant's burst, or the per-instance
 * fallback's burst / instances) is allowed only when the allowance is full, and charged in full
 * (ADR-016): plain GCRA would refuse it forever, and the sustained rate still holds.
 */
export interface RateLimit {
  ratePerSecond: number;
  burst: number;
}

export type TakeResult = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export interface GcraStep {
  result: TakeResult;
  /** The new tat to store; unchanged when the request is refused. */
  tat: number;
}

export function emissionIntervalUs(limit: RateLimit): number {
  return 1_000_000 / limit.ratePerSecond;
}

/** The same steps as GCRA_SCRIPT, for the in-process fallback. */
export function gcraStep(
  storedTat: number | undefined,
  nowUs: number,
  cost: number,
  limit: RateLimit,
): GcraStep {
  const interval = emissionIntervalUs(limit);
  const tat = Math.max(storedTat ?? nowUs, nowUs);
  const newTat = tat + cost * interval;
  const allowAt = newTat - Math.max(limit.burst, cost) * interval;
  if (allowAt > nowUs) {
    return {
      result: { allowed: false, retryAfterSeconds: Math.ceil((allowAt - nowUs) / 1_000_000) },
      tat,
    };
  }
  return { result: { allowed: true }, tat: newTat };
}

/**
 * KEYS[1] = rl:{tenant}; ARGV = emission interval µs, burst tolerance µs (interval × burst), cost.
 * Time comes from Redis, so every ingest instance uses one clock. Returns {allowed, retryAfterS}.
 * '%.0f' keeps the full integer: Lua's tostring would write 1.797e+15 and lose microseconds.
 */
export const GCRA_SCRIPT = `
local interval = tonumber(ARGV[1])
local cost = tonumber(ARGV[3])
local tolerance = math.max(tonumber(ARGV[2]), cost * interval)
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000000 + tonumber(t[2])
local tat = tonumber(redis.call('GET', KEYS[1])) or now
if tat < now then tat = now end
local new_tat = tat + cost * interval
local allow_at = new_tat - tolerance
if allow_at > now then
  return {0, math.ceil((allow_at - now) / 1000000)}
end
redis.call('SET', KEYS[1], string.format('%.0f', new_tat), 'PX', math.ceil((new_tat - now) / 1000) + 1000)
return {1, 0}
`;

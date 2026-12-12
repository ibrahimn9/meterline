/**
 * Shared by the k6 scenarios: the fixture written by loadtest/src/fixture.ts, and event bodies.
 * Runs inside k6 (goja), not Node: no npm imports.
 */
export const fixture = JSON.parse(open('/data/fixture.json'));

/** Inside the k6 container the host's services are reached through host networking. */
export const INGEST_URL = __ENV.INGEST_URL || fixture.ingestUrl;
export const API_URL = __ENV.API_URL || fixture.apiUrl;
export const RUN = __ENV.RUN || String(Date.now());

const pick = (list) => list[Math.floor(Math.random() * list.length)];

/** One event of the load plan: three in four are API calls, the rest token usage. */
export function event(customers, transactionId) {
  const tokens = Math.random() < 0.25;
  return {
    transaction_id: transactionId,
    customer_external_id: pick(customers).externalId,
    code: tokens ? 'tokens' : 'api_calls',
    properties: tokens
      ? { tokens: 1 + Math.floor(Math.random() * 4000), model: 'large' }
      : { route: '/v1/chat' },
  };
}

/** A batch body with transaction ids unique across VUs, iterations and runs. */
export function batch(customers, size) {
  const events = [];
  for (let i = 0; i < size; i += 1) {
    events.push(event(customers, `${RUN}-${String(__VU)}-${String(__ITER)}-${String(i)}`));
  }
  return JSON.stringify({ events });
}

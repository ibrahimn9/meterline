/**
 * Live traffic for the demo workspace through the real ingest API, with what real clients get
 * wrong: retries of the same event, an unknown customer, a missing field, a stale timestamp.
 *
 *   node --env-file=infra/compose/.env demo/src/live.ts [--seconds 90]
 */
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

import { INGEST_URL, loadState, log } from './env.ts';
import { CUSTOMERS } from './scenario.ts';

const { values: args } = parseArgs({ options: { seconds: { type: 'string', default: '90' } } });
const SECONDS = Number(args.seconds);
const state = await loadState();

const pick = <T>(list: readonly T[]): T => list[Math.floor(Math.random() * list.length)] as T;
const id = (prefix: string) => `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 20)}`;

/** One usage event; the code follows the customer's plan. */
function usage(): Record<string, unknown> {
  const customer = pick(CUSTOMERS);
  const base = {
    customer_external_id: customer.externalId,
    timestamp: new Date(Date.now() - Math.floor(Math.random() * 4000)).toISOString(),
  };
  return Math.random() < 0.35
    ? {
        ...base,
        transaction_id: id('gen'),
        code: 'llm_tokens',
        properties: {
          tokens: Math.round(customer.tokensPerEvent * (0.4 + Math.random())),
          model: pick(['halden-small', 'halden-small', 'halden-large']),
          region: pick(['eu-west', 'eu-west', 'eu-north']),
        },
      }
    : {
        ...base,
        transaction_id: id('req'),
        code: 'api_requests',
        properties: { endpoint: pick(['/v1/generate', '/v1/embed', '/v1/search']), status: 200 },
      };
}

const broken: (() => Record<string, unknown>)[] = [
  () => ({ ...usage(), customer_external_id: 'cus_staging_test' }),
  () => ({ ...usage(), timestamp: '2026-06-01T08:00:00Z' }),
  () => {
    const event = usage();
    delete event.code;
    return event;
  },
];

async function send(events: Record<string, unknown>[]): Promise<void> {
  const response = await fetch(`${INGEST_URL}/v1/events/batch`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${state.ingestKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ events }),
  });
  if (response.status >= 400 && response.status !== 422) {
    throw new Error(`ingest answered ${String(response.status)}: ${await response.text()}`);
  }
  await response.arrayBuffer();
}

let sent = 0;
for (let second = 0; second < SECONDS; second += 1) {
  const events = Array.from({ length: 2 + Math.floor(Math.random() * 4) }, usage);
  if (second % 12 === 5) events.push(pick(broken)());
  await send(events);
  sent += events.length;
  // A client that never saw the answer sends the same events again.
  if (second % 9 === 4) await send(events.slice(0, 2));
  await new Promise((resolve) => setTimeout(resolve, 1000));
}
log(`${String(sent)} events sent in ${String(SECONDS)} s`);

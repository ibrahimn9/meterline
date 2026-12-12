/**
 * ingest_burst (tech spec §6.4): 0 → 15,000 events/s over 60 s on a tenant with the default
 * limits (2,000 events/s, burst 10,000). Pass: everything over the limit gets 429 with
 * Retry-After, nothing gets a 5xx, and at 1,000 events/s afterwards every request is accepted.
 */
import http from 'k6/http';
import { check } from 'k6';
import execution from 'k6/execution';
import { Counter } from 'k6/metrics';

import { INGEST_URL, batch, fixture } from './common.js';

const accepted = new Counter('events_accepted');
const limited = new Counter('requests_429');
const serverErrors = new Counter('requests_5xx');

export const options = {
  scenarios: {
    burst: {
      executor: 'ramping-arrival-rate',
      exec: 'send',
      startRate: 0,
      timeUnit: '1s',
      preAllocatedVUs: 100,
      maxVUs: 600,
      stages: [{ target: 150, duration: '60s' }],
    },
    recovery: {
      executor: 'constant-arrival-rate',
      exec: 'send',
      startTime: '70s',
      rate: 10,
      timeUnit: '1s',
      duration: '30s',
      preAllocatedVUs: 10,
    },
  },
  thresholds: {
    requests_5xx: ['count==0'],
    'checks{check:429 carries Retry-After}': ['rate==1'],
    'checks{check:recovered: 202}': ['rate==1'],
  },
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
};

const params = {
  headers: {
    Authorization: `Bearer ${fixture.burst.ingestKey}`,
    'Content-Type': 'application/json',
  },
  tags: { name: 'POST /v1/events/batch' },
  responseCallback: http.expectedStatuses(202, 429),
};

export function send() {
  const res = http.post(
    `${INGEST_URL}/v1/events/batch`,
    batch(fixture.burst.customers, 100),
    params,
  );
  if (res.status === 202) accepted.add(100);
  if (res.status >= 500) serverErrors.add(1);
  if (res.status === 429) {
    limited.add(1);
    check(res, { '429 carries Retry-After': (r) => Number(r.headers['Retry-After']) >= 1 });
  }
  if (execution.scenario.name === 'recovery') {
    check(res, { 'recovered: 202': (r) => r.status === 202 });
  } else {
    check(res, { '202 or 429': (r) => r.status === 202 || r.status === 429 });
  }
}

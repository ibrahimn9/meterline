/**
 * usage_query (tech spec §6.4; NFR-PERF-03): 20 virtual users asking for one customer's priced
 * usage of the current period, after loadtest/src/preload-usage.ts has put the events into
 * ClickHouse. Spread over the load tenant's customers, paced under its 50 requests/s limit.
 * Pass: p95 < 200 ms.
 */
import http from 'k6/http';
import { check, sleep } from 'k6';

import { API_URL, fixture } from './common.js';

export const options = {
  scenarios: {
    usage: { executor: 'constant-vus', vus: 20, duration: __ENV.DURATION || '3m' },
  },
  thresholds: {
    'http_req_duration{name:GET /v1/customers/{id}/usage}': ['p(95)<200'],
    http_req_failed: ['rate==0'],
  },
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const params = {
  headers: { Authorization: `Bearer ${fixture.load.adminKey}` },
  tags: { name: 'GET /v1/customers/{id}/usage' },
};

export default function () {
  const customer =
    fixture.load.customers[Math.floor(Math.random() * fixture.load.customers.length)];
  const res = http.get(`${API_URL}/v1/customers/${customer.id}/usage`, params);
  check(res, { 'status 200': (r) => r.status === 200 });
  // 20 users at one request per ~0.5 s: about 40 requests/s.
  sleep(0.5);
}

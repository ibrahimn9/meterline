/**
 * dashboard_api (tech spec §6.4; NFR-PERF-06): 20 virtual users opening the dashboard's main pages
 * on the load tenant, each page's requests together, then 2–4 s of reading. About 20 requests/s in
 * all, under the 50 requests/s management limit of one tenant. Pass: p95 < 500 ms.
 */
import http from 'k6/http';
import { check, sleep } from 'k6';

import { API_URL, fixture } from './common.js';

const ENDPOINTS = [
  'GET /v1/invoices/summary',
  'GET /v1/ingestion/stats',
  'GET /v1/invoices',
  'GET /v1/customers',
  'GET /v1/customers/{id}',
  'GET /v1/customers/{id}/usage',
  'GET /v1/customers/{id}/upcoming-invoice',
  'GET /v1/invoices/{id}',
];

export const options = {
  scenarios: {
    dashboard: { executor: 'constant-vus', vus: 20, duration: __ENV.DURATION || '5m' },
  },
  thresholds: {
    http_req_duration: ['p(95)<500'],
    http_req_failed: ['rate<0.001'],
    // One per endpoint, so the summary shows which page data is slow.
    ...Object.fromEntries(
      ENDPOINTS.map((name) => [`http_req_duration{name:${name}}`, ['p(95)<500']]),
    ),
  },
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const auth = { Authorization: `Bearer ${fixture.load.adminKey}` };
const get = (path, name) => ['GET', `${API_URL}${path}`, null, { headers: auth, tags: { name } }];
const pick = (list) => list[Math.floor(Math.random() * list.length)];

function page(requests) {
  const responses = http.batch(requests);
  for (const res of responses) check(res, { 'status 200': (r) => r.status === 200 });
  return responses;
}

export default function () {
  const customer = pick(fixture.load.customers);
  const roll = Math.random();
  if (roll < 0.2) {
    // S1 overview
    page([
      get('/v1/invoices/summary', 'GET /v1/invoices/summary'),
      get('/v1/ingestion/stats?range=24h', 'GET /v1/ingestion/stats'),
      get('/v1/invoices?status=payment_failed&limit=5', 'GET /v1/invoices'),
    ]);
  } else if (roll < 0.4) {
    // S2 customers
    page([get('/v1/customers?limit=50', 'GET /v1/customers')]);
  } else if (roll < 0.75) {
    // S3 customer
    page([
      get(`/v1/customers/${customer.id}`, 'GET /v1/customers/{id}'),
      get(`/v1/customers/${customer.id}/usage`, 'GET /v1/customers/{id}/usage'),
      get(
        `/v1/customers/${customer.id}/upcoming-invoice`,
        'GET /v1/customers/{id}/upcoming-invoice',
      ),
    ]);
  } else {
    // Invoices list, then S4 for one of them when there are any
    const [list] = page([get('/v1/invoices?limit=50', 'GET /v1/invoices')]);
    const invoices = list.status === 200 ? list.json('data') : [];
    if (invoices.length > 0) {
      page([get(`/v1/invoices/${pick(invoices).id}?expand=lines`, 'GET /v1/invoices/{id}')]);
    }
  }
  sleep(2 + Math.random() * 2);
}

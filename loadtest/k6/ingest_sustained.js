/**
 * ingest_sustained + freshness (tech spec §6.4; NFR-PERF-01, -02, -04): 5,000 events/s as
 * 50 requests/s × 100 events for DURATION (default 15m), and meanwhile one probe event per second,
 * polled on GET /v1/events/{id} until it is counted and its ClickHouse row is readable.
 */
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';

import { API_URL, INGEST_URL, RUN, batch, event, fixture } from './common.js';

const DURATION = __ENV.DURATION || '15m';
const RATE = Number(__ENV.RATE || 50);
const BATCH = Number(__ENV.BATCH || 100);

const freshness = new Trend('freshness_ms', true);
const lostProbes = new Counter('probes_not_visible_in_60s');
const eventsSent = new Counter('events_accepted');

export const options = {
  discardResponseBodies: false,
  scenarios: {
    ingest: {
      executor: 'constant-arrival-rate',
      exec: 'ingest',
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: 50,
      maxVUs: 400,
    },
    freshness: {
      executor: 'constant-arrival-rate',
      exec: 'probe',
      rate: 1,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: 20,
      maxVUs: 80,
    },
  },
  thresholds: {
    'http_req_duration{scenario:ingest}': ['p(95)<50', 'p(99)<150'],
    'http_req_failed{scenario:ingest}': ['rate==0'],
    'checks{scenario:ingest}': ['rate==1'],
    freshness_ms: ['p(95)<10000'],
    probes_not_visible_in_60s: ['count==0'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const ingestHeaders = {
  headers: {
    Authorization: `Bearer ${fixture.load.ingestKey}`,
    'Content-Type': 'application/json',
  },
  tags: { name: 'POST /v1/events/batch' },
};

export function ingest() {
  const res = http.post(
    `${INGEST_URL}/v1/events/batch`,
    batch(fixture.load.customers, BATCH),
    ingestHeaders,
  );
  const ok = check(res, {
    202: (r) => r.status === 202,
    'all accepted': (r) => r.status === 202 && r.json('accepted') === BATCH,
  });
  if (ok) eventsSent.add(BATCH);
}

export function probe() {
  const id = `${RUN}-probe-${String(__VU)}-${String(__ITER)}`;
  const sent = Date.now();
  const res = http.post(
    `${INGEST_URL}/v1/events`,
    JSON.stringify(event(fixture.load.customers, id)),
    {
      headers: {
        Authorization: `Bearer ${fixture.load.ingestKey}`,
        'Content-Type': 'application/json',
      },
      tags: { name: 'POST /v1/events (probe)' },
    },
  );
  if (res.status !== 202) return;
  const lookup = {
    headers: { Authorization: `Bearer ${fixture.load.adminKey}` },
    tags: { name: 'GET /v1/events/{id}' },
    // 404 is the answer until the sink has read the probe's partition offset.
    responseCallback: http.expectedStatuses(200, 404),
  };
  while (Date.now() - sent < 60_000) {
    sleep(0.25);
    const seen = http.get(`${API_URL}/v1/events/${id}`, lookup);
    // Visible to usage queries: registered and readable from ClickHouse.
    if (seen.status === 200 && seen.json('status') === 'counted' && seen.json('event') !== null) {
      freshness.add(Date.now() - sent);
      return;
    }
  }
  lostProbes.add(1);
}

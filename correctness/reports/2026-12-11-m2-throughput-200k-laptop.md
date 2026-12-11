# Replay correctness run: PASS

Run at 2026-12-11T22:19:07.121Z, seed 42.

## Input

- 200000 unique events over 50 customers and 3 metrics
- 20000 duplicates (10007 identical, 9993 with changed timestamp and properties): 220000 events sent, shuffled
- 8 parallel senders, 100 events per request, paced at 1000000 events/s; 5% of requests cut off by a client-side timeout and retried
- Chaos: off

## Timings

- Send phase: 9702 ms for 2200 requests (2305 attempts; 105 client timeouts)
- Ingest: 22676 events/s acknowledged over the send phase; request latency (202, client side, 100 events) p50 26.2 ms, p95 43.5 ms, p99 64.8 ms
- Sink caught up 8920 ms after the last acknowledgement; 10740 unique events/s stored end to end
- Log messages read back: 229400; physical rows in ClickHouse before OPTIMIZE: 200000

## Chaos log

None.

## Checks

| Check | Expected | Actual | Result |
|---|---|---|---|
| 0. Every unique event acknowledged, none rejected | 200000 acknowledged, 0 rejected | 200000 acknowledged, 0 rejected | pass |
| 1. ClickHouse count() FINAL = unique events (NFR-COR-01) | 200000 | 200000 | pass |
| 2. Registry rows = unique events | 200000 | 200000 | pass |
| 3a. count() per customer and metric = generator (NFR-COR-01) | 0 of 150 differ | 0 of 150 differ | pass |
| 3b. sum(tokens) per customer and metric = first copy in the log, exact decimals (FR-ING-04) | 0 of 150 differ | 0 of 150 differ | pass |
| 4. Every 202-acknowledged transaction_id is stored (NFR-COR-02) | 0 of 200000 missing | 0 of 200000 missing | pass |
| Watermark = end offset on every partition (LLD 3 §4) | true | true | pass |
| 5. Reconciliation (LLD 2 §4.7) after OPTIMIZE … FINAL returns no rows | 0 | 0 | pass |

# Meterline

A usage-based billing engine. Companies send it usage events; it turns them into exact invoices, charges them through Stripe (test mode only) and sends signed webhooks. Every invoice line can be traced back to the raw events behind it.

![An invoice line opened to show its free units, price tiers and rounding](case-study/screens/detail-calculation-light.webp)

## How it works

1. **Ingest API** checks each event and answers `202` once Redpanda has stored it.
2. **Sink** removes duplicates against a permanent ID registry in PostgreSQL, then stores new events in ClickHouse.
3. **Worker** closes billing periods, once every event received before the deadline is stored. It prices usage from the raw events, issues the invoice, charges it, and retries failed payments and webhooks.
4. **Management API and dashboard** cover customers, plans, metrics, invoices, webhooks and the audit log.

## Measured

On an 8-core laptop that also generated the load:

| Test | Target | Measured |
|---|---|---|
| Events lost or counted twice: 1,000,000 events plus 100,000 duplicates, with services killed during the run ([report](correctness/reports/2026-12-12-m7-replay-1m.md)) | 0 | 0 |
| Close 10,000 subscriptions | < 5 min | 2 min 38 s |
| Events accepted per second, 15 minutes | 5,000 | 4,924 (missed) |
| Usage query on 64 million events, p95 with 20 users | < 200 ms | 459 ms (missed) |

All results and the reasons for the misses are in the [load-test report](loadtest/reports/2026-12-13-m7-laptop.md).

## Run it

Needs Docker, Node.js 26 and pnpm.

```sh
pnpm install
sh demo/demo.sh up     # the full system with four months of synthetic billing
sh demo/demo.sh down   # stop it and delete its data
```

The dashboard is then on http://localhost:5173. [demo/README.md](demo/README.md) says where the sign-in is, and what is real and what is simulated.

## Tests

```sh
pnpm test:unit          # pricing, money, periods, property tests
pnpm test:integration   # against real PostgreSQL, ClickHouse and Redpanda containers
pnpm correctness:replay # the duplicate-and-crash test, scaled down
```

## Status

Version 1 and the v1.1 additions (SDK, usage thresholds, prepaid credits, mid-period plan changes) are complete. It is not hosted, and it has not yet run against Stripe's own test mode: payment tests use an in-memory stand-in.

## Layout

| Folder | Contents |
|---|---|
| `apps/` | `ingest`, `sink`, `api`, `worker`, `dashboard` |
| `packages/` | pricing and money (`domain`), database access, contracts, SDK and shared code |
| `demo/`, `case-study/` | the local demo, and the presentation page made from its screenshots |
| `correctness/`, `loadtest/` | the replay harness, the k6 scenarios and their reports |

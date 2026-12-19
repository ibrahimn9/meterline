<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/dashboard/assets/logo/meterline-mark-inverse.svg">
  <img src="apps/dashboard/assets/logo/meterline-mark.svg" alt="" width="72" height="72">
</picture>

# Meterline

**A usage-based billing engine that can explain every cent.**

Send it what your customers use. It counts each event once, prices it, issues the invoice,
collects the payment, and shows the exact events behind any line.

[![CI](https://github.com/ibrahimn9/meterline/actions/workflows/ci.yml/badge.svg)](https://github.com/ibrahimn9/meterline/actions/workflows/ci.yml)
![Node.js 26](https://img.shields.io/badge/Node.js-26-1c1d20)
![TypeScript strict](https://img.shields.io/badge/TypeScript-strict-455ce9)

[Try it](#try-it-in-one-command) · [Screenshots](#screenshots) · [How it works](#how-it-works) · [Results](#does-it-hold-up) · [Development](#development)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="case-study/screens/overview-dark.webp">
  <img src="case-study/screens/overview-light.webp" alt="The Meterline dashboard: amount billed this month, events per day, and payments that need attention">
</picture>

</div>

## Why I built this

Charging per API call or per token sounds simple: count things, multiply by a price. Then a client times out and sends the same event twice. A server dies halfway through a batch. An event arrives an hour after the invoice went out. Each of those can quietly turn into a wrong bill, and the customer is usually the one who finds it.

I wanted to see what it takes to get this right. Meterline is the result. It is built around three promises:

- **An accepted event is never lost.** The API answers `202` only once the event is safely stored in the log.
- **An event is never billed twice,** however often it is retried and wherever a service crashes.
- **Every invoice can be recalculated** from the raw events, line by line, whenever someone asks.

## What it does

- **Metering:** count, sum, max and unique count, with filters on event properties
- **Pricing:** flat, per unit, graduated tiers, volume tiers and packages, with free units and versioned plans
- **Invoicing:** monthly periods, gapless numbers, PDFs, credit notes, voids, and late usage billed on the next invoice
- **Payments:** Stripe in test mode, with retries after 1, 3 and 7 days
- **Webhooks:** signed, retried for about three days, then kept so you can send them again
- **Prepaid credits, usage alerts and mid-period plan changes**
- **A dashboard** for all of it, in light and dark
- **A TypeScript client** that batches events and retries safely

Several companies can share one installation. PostgreSQL row-level security keeps their data apart.

## Try it in one command

You need Docker, Node.js 26 and [pnpm](https://pnpm.io/installation).

```sh
git clone https://github.com/ibrahimn9/meterline.git
cd meterline
pnpm install
sh demo/demo.sh up
```

This starts the whole system and fills it with four months of billing for an invented company and its 14 customers. It takes a few minutes. Then open http://localhost:5173 and sign in with the email and password from `demo/data/state.json`.

Now send an event yourself, **twice**:

```sh
INGEST_KEY=$(node -p "require('./demo/data/state.json').ingestKey")

for i in 1 2; do
  curl http://localhost:3000/v1/events \
    -H "Authorization: Bearer $INGEST_KEY" \
    -H "Content-Type: application/json" \
    -d '{
      "transaction_id": "my-first-event",
      "customer_external_id": "cus_kestrel_notes",
      "code": "llm_tokens",
      "properties": { "tokens": 1200 }
    }'
done
```

Both calls are accepted, as a retry should be. Look up `my-first-event` on the Events page: it was counted once, with one duplicate.

When you are done, `sh demo/demo.sh down` stops everything and deletes the demo's data.

> [!NOTE]
> You don't need any keys. The demo uses a stand-in for Stripe, and some customers have declined cards on purpose, so you can see the retries. [demo/README.md](demo/README.md) lists what is real and what is simulated.

## Screenshots

**Open a line and see how it was calculated.** Free units, each price tier, the exact amount, and the one rounding at the end.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="case-study/screens/detail-calculation-dark.webp">
  <img src="case-study/screens/detail-calculation-light.webp" alt="An invoice line opened to show its free units, three price tiers and the rounding">
</picture>

| | |
|---|---|
| ![A customer's usage this period and the estimated invoice](case-study/screens/customer-light.webp)<br>A customer's month so far, with the estimated invoice | ![Events per hour and the reasons events were rejected](case-study/screens/events-7d-light.webp)<br>Incoming events, and why some were rejected |
| ![Verification of an invoice, line by line](case-study/screens/invoice-verification-light.webp)<br>An invoice checked again from its raw events | ![A payment that failed and then succeeded](case-study/screens/invoice-payment-recovered-light.webp)<br>A declined card that went through a day later |
| ![The list of invoices with their status and total](case-study/screens/invoices-light.webp)<br>Every invoice, with its status | ![Webhook deliveries that failed ten times](case-study/screens/webhook-dead-letters-light.webp)<br>Webhooks that could not be delivered, ready to send again |

The other screens are in [case-study/screens](case-study/screens).

## How it works

```mermaid
flowchart LR
    C[Your app] -->|events| I[Ingest API]
    I -->|stores, then answers 202| L[(Redpanda<br>event log)]
    L --> S[Sink]
    S -->|which IDs are new?| P[(PostgreSQL<br>IDs, invoices)]
    S -->|new events only| H[(ClickHouse<br>usage)]
    H --> W[Worker<br>prices and closes periods]
    P <--> W
    W -->|charge| T[Stripe]
    W -->|signed webhooks| R[Your server]
    P --> A[API + dashboard]
    H --> A
```

Three ideas do most of the work:

**Duplicates are stopped in more than one place.** All copies of an event go through the same partition, so they are handled one after the other. PostgreSQL remembers every transaction ID. Each batch written to ClickHouse carries a token, so replaying it after a crash changes nothing. Billing queries also collapse any copy that still gets through.

**A period closes when the data is in, not when the clock says so.** After the deadline, the worker notes where each log partition ends. It issues the invoice only once the sink has stored everything up to those points.

**Invoices come from events, not counters.** A wrong counter can't be explained or repaired. Raw events can always be added up again.

## Does it hold up?

I sent one million events plus 100,000 duplicates, and killed services while they were being processed. **Nothing was lost and nothing was counted twice.** ([report](correctness/reports/2026-12-12-m7-replay-1m.md))

I also measured speed, with everything including the load generator on one 8-core laptop:

| | Target | Measured | |
|---|---|---|---|
| Close 10,000 subscriptions | under 5 min | 2 min 38 s | met |
| Dashboard API, p95 | under 500 ms | 190 ms | met |
| Events per second, held for 15 min | 5,000 | 4,924 | missed |
| Ingest response, p95 | under 50 ms | 99 ms | missed |
| Event visible in usage, p95 | under 10 s | 14 s | missed |
| Usage query over 64 million events, p95, 20 users | under 200 ms | 459 ms | missed |

The targets were set for a server, and I haven't run it on one yet. The ingest misses came from the laptop's disk. The [load-test report](loadtest/reports/2026-12-13-m7-laptop.md) has the details. The dashboard figure is from a later run, after I fixed its slowest query.

## Sending events from TypeScript

The client queues events, sends them in batches, and retries with the same IDs, so a retry is never billed twice. It isn't on npm yet; it lives in [packages/sdk](packages/sdk).

```ts
import { MeterlineClient } from '@meterline/sdk';

const meterline = new MeterlineClient({
  baseUrl: 'http://localhost:3000',
  apiKey: process.env.METERLINE_INGEST_KEY!,
});

meterline.track({
  customerId: 'cus_kestrel_notes',
  code: 'llm_tokens',
  properties: { tokens: 1200 },
});

await meterline.close(); // sends what is left before your process exits
```

The HTTP API is described in [openapi.json](packages/contracts/openapi.json).

## Development

```sh
pnpm stack:up     # PostgreSQL, ClickHouse, Redpanda and Redis in Docker
pnpm db:migrate
pnpm build
```

| Command | What it runs |
|---|---|
| `pnpm test:unit` | Pricing, money and period logic, including property tests |
| `pnpm test:integration` | The services against real database and log containers |
| `pnpm correctness:replay` | A smaller version of the duplicate-and-crash test |
| `pnpm e2e` | The dashboard in a real browser |
| `pnpm ci:local` | Everything CI runs |

The demo and the dev stack use the same ports, so run one at a time.

```text
apps/         ingest, sink, api, worker, dashboard
packages/     pricing and money (domain), database access, contracts, SDK, shared code
demo/         the local demo
case-study/   the presentation page and its screenshots
correctness/  the duplicate-and-crash test and its reports
loadtest/     load tests and their reports
infra/        Docker Compose files
```

**Built with** TypeScript, NestJS, PostgreSQL, ClickHouse, Redpanda, Redis, graphile-worker, React, TanStack and Vite. Tested with Vitest, Testcontainers, Playwright and k6.

## Before you use it for real

This is a personal project, not a product. Some things to know:

- It accepts Stripe test keys only, and refuses to start with a live one.
- Payments are tested against a stand-in for Stripe. It has not run against Stripe's own test mode yet.
- It has only run on a laptop, with a single copy of each database.
- It bills in euros only and doesn't calculate tax.

## Author

Designed and built by **Ibrahim Hamdani**, software engineer and architect. [Case study](https://ibrahimhamdani.dev/projects/meterline) · [Portfolio](https://ibrahimhamdani.dev) · [LinkedIn](https://www.linkedin.com/in/ibrahimn9/)

Found a bug or have a question? [Open an issue](https://github.com/ibrahimn9/meterline/issues).

## License

[MIT](LICENSE). The bundled fonts and icons keep their own licenses, in [apps/dashboard/assets/licenses](apps/dashboard/assets/licenses).

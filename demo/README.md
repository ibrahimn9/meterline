# Local demo

Meterline with four months of billing: "Halden AI", an invented speech and language API company, and its 14 invented customers.

```sh
pnpm stack:down          # the demo uses the dev stack's ports
sh demo/demo.sh up       # fresh stack, services, seed, 80 s of live traffic
sh demo/demo.sh shots    # every screen, light and dark, into demo/data/screens
sh demo/demo.sh down     # stops everything and deletes the demo's volumes
```

After `up`, the dashboard is on http://localhost:5173. The sign-in is in `demo/data/state.json` (gitignored).

**Real:** the catalog, customers and subscriptions go through the API. Every invoice is priced, numbered, finalized and charged by the worker's own code, run in time order on a simulated clock. The live traffic goes through ingest, Redpanda and the sink. Every invoice can be checked against its raw events on its Verification tab.

**Simulated:** past usage is loaded straight into ClickHouse. Stripe is the in-memory fake used by the tests, and webhook receivers are a function that answers 200 or 503. No payment provider and no outside server is contacted.

The seed is deterministic: the same start date gives the same invoices, to the cent.

| Customer | Shows |
|---|---|
| Kestrel Notes | usage that arrives after the invoice, billed as an adjustment on the next one |
| Mercato Vivo | a prepaid credit applied at period close |
| Tidepool Labs | a declined card that succeeds on the retry a day later |
| Brightloom Health | four declined attempts, then an unpaid invoice |
| Petit Pois | no card on file |
| Fjordline Travel | a credit note on a paid invoice |

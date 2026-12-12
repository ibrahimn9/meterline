/**
 * Load-test fixture (tech spec §6.4) on the dev stack, through the public API like a real tenant:
 *
 *   node loadtest/src/fixture.ts [--customers 200]
 *
 * Creates two workspaces. `load` sends the sustained, freshness, usage and dashboard scenarios;
 * its ingest rate is raised by an operator setting (no API sets it), as the replay harness does,
 * so the scenarios measure the system, not the tenant's limit. `burst` keeps the default limits
 * (2,000 events/s, burst 10,000) so the burst scenario sees real 429s. Writes
 * loadtest/data/fixture.json (gitignored: it holds the keys).
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { catalog, workspace } from './api.ts';
import { API_URL, INGEST_URL, operatorClient } from './dev-stack.ts';

const { values: args } = parseArgs({
  options: { customers: { type: 'string', default: '200' } },
});
const CUSTOMERS = Number(args.customers);
if (!Number.isInteger(CUSTOMERS) || CUSTOMERS < 1) throw new Error('--customers must be ≥ 1');

/** The load tenant's ingest allowance: far above any scenario's rate. */
const LOAD_RATE_PER_S = 100_000;
const DATA = new URL('../data/', import.meta.url);

const load = await workspace('Load test', 'LOAD');
const burst = await workspace('Burst test', 'BURST');

const operator = operatorClient();
await operator.connect();
try {
  await operator.query(
    'UPDATE tenants SET ingest_rate_per_s = $2, ingest_burst = $2 WHERE id = $1',
    [load.tenantId, LOAD_RATE_PER_S],
  );
} finally {
  await operator.end();
}

const customers = await catalog(load, CUSTOMERS);
const burstCustomers = await catalog(burst, 5);

await mkdir(DATA, { recursive: true });
await writeFile(
  new URL('fixture.json', DATA),
  `${JSON.stringify({ ingestUrl: INGEST_URL, apiUrl: API_URL, createdAt: new Date().toISOString(), load: { ...load, customers }, burst: { ...burst, customers: burstCustomers } }, null, 2)}\n`,
);
process.stdout.write(
  `fixture: load tenant ${load.tenantId} with ${String(customers.length)} customers, burst tenant ${burst.tenantId}\n`,
);

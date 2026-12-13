/**
 * Replay correctness harness (tech spec §6.3; NFR-COR-01, NFR-COR-02, NFR-REL-01).
 *
 *   pnpm build && pnpm correctness:replay [--events 50000] [--report correctness/reports/x.md]
 *
 * Starts throwaway infrastructure, runs the built ingest and sink as child processes, sends the
 * generated events while killing ingest and sink with SIGKILL, then checks that every acknowledged
 * event is stored exactly once. Exits 1 if any check fails.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { parseArgs } from 'node:util';

import { generate } from './generate.ts';
import { managedProcess } from './processes.ts';
import type { ManagedProcess } from './processes.ts';
import { createRng } from './prng.ts';
import { renderReport } from './report.ts';
import type { ChaosEntry } from './report.ts';
import { sendAll } from './send.ts';
import { startStack } from './stack.ts';
import { caughtUp, endOffsets, verify, watermarks } from './verify.ts';

const { values: args } = parseArgs({
  options: {
    events: { type: 'string', default: '50000' },
    'duplicate-ratio': { type: 'string', default: '0.1' },
    customers: { type: 'string', default: '50' },
    seed: { type: 'string', default: '42' },
    senders: { type: 'string', default: '8' },
    'batch-size': { type: 'string', default: '100' },
    rate: { type: 'string', default: '2500' },
    'chaos-min-s': { type: 'string', default: '2' },
    'chaos-max-s': { type: 'string', default: '5' },
    'restart-after-s': { type: 'string', default: '1' },
    'no-chaos': { type: 'boolean', default: false },
    report: { type: 'string' },
  },
});

const num = (name: keyof typeof args): number => {
  const value = Number(args[name]);
  if (!Number.isFinite(value) || value < 0)
    throw new Error(`--${name} must be a non-negative number`);
  return value;
};

const ROOT = new URL('../../', import.meta.url);
const DATA_DIR = new URL('correctness/data/', ROOT);
const INGEST_ENTRY = new URL('apps/ingest/dist/main.js', ROOT).pathname;
const SINK_ENTRY = new URL('apps/sink/dist/main.js', ROOT).pathname;
const INGEST_PORT = 18_181;
const SINK_PORT = 18_182;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
const run = promisify(execFile);

for (const entry of [INGEST_ENTRY, SINK_ENTRY]) {
  if (!existsSync(entry)) throw new Error(`${entry} is missing: run pnpm build first`);
}
await mkdir(DATA_DIR, { recursive: true });

const options = {
  seed: num('seed'),
  uniqueEvents: num('events'),
  duplicateRatio: num('duplicate-ratio'),
  customers: num('customers'),
  nowMs: Date.now(),
};
const chaosEnabled = !args['no-chaos'];
const log = (message: string) => {
  process.stdout.write(`[replay ${new Date().toISOString().slice(11, 19)}] ${message}\n`);
};

const generated = generate(options);
log(`generated ${String(generated.sends.length)} sends (${String(generated.uniqueEvents)} unique)`);

const t0 = performance.now();
const stack = await startStack(generated.customers);
log(`infrastructure up in ${String(Math.round(performance.now() - t0))} ms`);
// Check 6 compares the hourly rollup with the rows in events, which only holds while no merge has
// collapsed a crash copy. Paused merges leave about 600 parts per 50,000 events, so larger runs
// would reach ClickHouse's parts limits: they keep merges on and skip the check.
const ROLLUP_CHECK_MAX_EVENTS = 100_000;
const mergesPaused = generated.uniqueEvents <= ROLLUP_CHECK_MAX_EVENTS;
if (mergesPaused) await stack.ch.command({ query: 'SYSTEM STOP MERGES events' });
else log(`check 6 skipped: more than ${String(ROLLUP_CHECK_MAX_EVENTS)} events need merges`);

const runId = new Date().toISOString().replace(/[:.]/g, '-');
const ingest = managedProcess({
  name: 'ingest',
  entry: INGEST_ENTRY,
  port: INGEST_PORT,
  logFile: new URL(`ingest-${runId}.log`, DATA_DIR).pathname,
  env: {
    DATABASE_URL: stack.appUrl,
    REDIS_URL: stack.redis.url,
    REDPANDA_BROKERS: stack.redpanda.brokers,
    LOG_LEVEL: 'warn',
  },
});
const sink = managedProcess({
  name: 'sink',
  entry: SINK_ENTRY,
  port: SINK_PORT,
  logFile: new URL(`sink-${runId}.log`, DATA_DIR).pathname,
  env: {
    DATABASE_URL: stack.appUrl,
    CLICKHOUSE_URL: stack.clickhouse.url,
    CLICKHOUSE_USER: stack.clickhouse.username,
    CLICKHOUSE_PASSWORD: stack.clickhouse.password,
    CLICKHOUSE_DB: stack.chDatabase,
    REDPANDA_BROKERS: stack.redpanda.brokers,
    LOG_LEVEL: 'warn',
  },
});

let exitCode: number;
try {
  await Promise.all([ingest.start(), sink.start()]);
  log('ingest and sink ready');

  const chaosLog: ChaosEntry[] = [];
  const at = () => Math.round((performance.now() - sendStart) / 100) / 10;
  let sending = true;
  // A call, not the variable: the chaos loop must re-read it after each await.
  const isSending = () => sending;
  const chaosRng = createRng(options.seed + 1);
  const restartAfterMs = num('restart-after-s') * 1000;

  const chaos = async () => {
    const minMs = num('chaos-min-s') * 1000;
    const maxMs = num('chaos-max-s') * 1000;
    let pausedClickHouse = false;
    let kills = 0;
    // Alternating targets: a short run still kills both. The full run (§6.3) can pick at random.
    let nextTarget: ManagedProcess = chaosRng.next() < 0.5 ? sink : ingest;
    while (isSending()) {
      await sleep(minMs + chaosRng.int(Math.max(1, maxMs - minMs)));
      if (!isSending()) return;
      // Once, ClickHouse stops answering for 5 s (a paused container: inserts hang, then resume).
      if (!pausedClickHouse && kills >= 2) {
        pausedClickHouse = true;
        const id = stack.clickhouse.container.getId();
        chaosLog.push({ atS: at(), action: 'pause ClickHouse for 5 s' });
        await run('docker', ['pause', id]);
        await sleep(5000);
        await run('docker', ['unpause', id]);
        continue;
      }
      const target = nextTarget;
      nextTarget = target === sink ? ingest : sink;
      kills += 1;
      chaosLog.push({ atS: at(), action: `kill -9 ${target.name}` });
      await target.kill();
      await sleep(restartAfterMs);
      const restartStart = performance.now();
      await target.start();
      chaosLog.push({
        atS: at(),
        action: `${target.name} ready again (${String(Math.round(performance.now() - restartStart))} ms after restart)`,
      });
    }
  };

  const sendStart = performance.now();
  const chaosDone = chaosEnabled ? chaos() : Promise.resolve();
  const sent = await sendAll({
    url: `http://127.0.0.1:${String(INGEST_PORT)}/v1/events/batch`,
    apiKey: stack.apiKey,
    events: generated.sends,
    batchSize: num('batch-size'),
    senders: num('senders'),
    eventsPerSecond: num('rate'),
    timeoutRetryRatio: 0.05,
    rng: createRng(options.seed + 2),
  });
  sending = false;
  await chaosDone;
  log(
    `sent in ${String(Math.round(sent.durationMs))} ms: ${String(sent.acknowledged.size)} acknowledged, ` +
      `${String(sent.rejected.length)} rejected, ${String(sent.attempts)} attempts for ${String(sent.requests)} requests`,
  );
  if (!sink.running) await sink.start();

  const catchUpStart = performance.now();
  for (;;) {
    if (caughtUp(await endOffsets(stack.redpanda.brokers), await watermarks(stack.pgAdmin))) break;
    if (performance.now() - catchUpStart > 300_000)
      throw new Error('sink did not catch up in 5 min');
    await sleep(200);
  }
  const catchUpMs = performance.now() - catchUpStart;
  log(`sink caught up ${String(Math.round(catchUpMs))} ms after the last send`);

  await Promise.all([ingest.stop(), sink.stop()]);
  const verified = await verify({
    ch: stack.ch,
    pgAdmin: stack.pgAdmin,
    brokers: stack.redpanda.brokers,
    tenantId: stack.tenantId,
    uniqueEvents: generated.uniqueEvents,
    expectedCounts: generated.expectedCounts,
    customerIds: stack.customerIds,
    acknowledged: sent.acknowledged,
    mergesPaused,
  });
  verified.checks.unshift({
    name: '0. Every unique event acknowledged, none rejected',
    expected: `${String(generated.uniqueEvents)} acknowledged, 0 rejected`,
    actual: `${String(sent.acknowledged.size)} acknowledged, ${String(sent.rejected.length)} rejected`,
    pass: sent.acknowledged.size === generated.uniqueEvents && sent.rejected.length === 0,
  });

  const report = renderReport({
    options,
    sends: generated.sends.length,
    duplicates: generated.duplicates,
    chaosEnabled,
    sent,
    catchUpMs,
    chaosLog,
    verified,
    settings: {
      senders: num('senders'),
      batchSize: num('batch-size'),
      rate: num('rate'),
    },
  });
  process.stdout.write(`\n${report}\n`);
  if (args.report) {
    await writeFile(args.report, report);
    log(`report written to ${args.report}`);
  }
  exitCode = verified.checks.every((c) => c.pass) ? 0 : 1;
} finally {
  await Promise.allSettled([ingest.stop(), sink.stop()]);
  await stack.stop();
}
process.exit(exitCode);

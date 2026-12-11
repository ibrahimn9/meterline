import type { Generated, GenerateOptions } from './generate.ts';
import type { SendResult } from './send.ts';
import type { VerifyResult } from './verify.ts';

export interface ChaosEntry {
  atS: number;
  action: string;
}

export interface ReportInput {
  options: GenerateOptions;
  sends: number;
  duplicates: Generated['duplicates'];
  chaosEnabled: boolean;
  sent: SendResult;
  catchUpMs: number;
  chaosLog: ChaosEntry[];
  verified: VerifyResult;
  settings: { senders: number; batchSize: number; rate: number };
}

/** The markdown report of tech spec §6.3: counts, chaos log, timings. */
export function renderReport(r: ReportInput): string {
  const pass = r.verified.checks.every((c) => c.pass);
  const failed = Object.entries(r.sent.failedAttempts)
    .map(([kind, n]) => `${kind} ${String(n)}`)
    .join(', ');
  return [
    `# Replay correctness run: ${pass ? 'PASS' : 'FAIL'}`,
    '',
    `Run at ${new Date().toISOString()}, seed ${String(r.options.seed)}.`,
    '',
    '## Input',
    '',
    `- ${String(r.options.uniqueEvents)} unique events over ${String(r.options.customers)} customers and 3 metrics`,
    `- ${String(r.duplicates.identical + r.duplicates.changed)} duplicates (${String(r.duplicates.identical)} identical, ${String(r.duplicates.changed)} with changed timestamp and properties): ${String(r.sends)} events sent, shuffled`,
    `- ${String(r.settings.senders)} parallel senders, ${String(r.settings.batchSize)} events per request, paced at ${String(r.settings.rate)} events/s; 5% of requests cut off by a client-side timeout and retried`,
    `- Chaos: ${r.chaosEnabled ? 'on' : 'off'}`,
    '',
    '## Timings',
    '',
    `- Send phase: ${String(Math.round(r.sent.durationMs))} ms for ${String(r.sent.requests)} requests (${String(r.sent.attempts)} attempts; ${String(r.sent.clientTimeouts)} client timeouts${failed ? `; failed attempts: ${failed}` : ''})`,
    `- Sink caught up ${String(Math.round(r.catchUpMs))} ms after the last acknowledgement`,
    `- Log messages read back: ${String(r.verified.logMessages)}; physical rows in ClickHouse before OPTIMIZE: ${String(r.verified.physicalBeforeOptimize)}`,
    '',
    '## Chaos log',
    '',
    ...(r.chaosLog.length === 0
      ? ['None.']
      : [
          '| t (s) | Action |',
          '|---:|---|',
          ...r.chaosLog.map((c) => `| ${String(c.atS)} | ${c.action} |`),
        ]),
    '',
    '## Checks',
    '',
    '| Check | Expected | Actual | Result |',
    '|---|---|---|---|',
    ...r.verified.checks.map(
      (c) => `| ${c.name} | ${c.expected} | ${c.actual} | ${c.pass ? 'pass' : '**FAIL**'} |`,
    ),
    '',
  ].join('\n');
}

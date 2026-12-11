import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';

import { boundaryConfigs, moneyConfigs } from './eslint-rules.ts';

// Type-aware rules are left out: they need files on disk inside a tsconfig. The rules under
// test here are purely syntactic.
const eslint = new ESLint({
  cwd: process.cwd(),
  overrideConfigFile: true,
  overrideConfig: [
    { files: ['**/*.ts'], languageOptions: { parser: tseslint.parser } },
    ...boundaryConfigs,
    ...moneyConfigs,
  ],
});

async function messagesFor(filePath: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? []).map((m) => `${m.ruleId ?? 'parse'}: ${m.message}`);
}

describe('import boundaries (tech spec §2)', () => {
  it('lets packages/domain import only itself and decimal.js', async () => {
    const file = 'packages/domain/src/money/x.ts';
    expect(await messagesFor(file, "import { Decimal } from 'decimal.js';")).toEqual([]);
    expect(await messagesFor(file, "import { a } from './a.ts';")).toEqual([]);
    expect(await messagesFor(file, "import { b } from '../b.ts';")).toEqual([]);

    for (const banned of ['node:fs', 'zod', 'pg', '@meterline/db', 'decimal.js/decimal.mjs']) {
      const messages = await messagesFor(file, `import x from '${banned}';`);
      expect(messages, banned).toHaveLength(1);
      expect(messages[0]).toMatch(/packages\/domain is pure/);
    }
  });

  it('keeps pg and kysely inside packages/db', async () => {
    expect(await messagesFor('packages/db/src/pool.ts', "import pg from 'pg';")).toEqual([]);
    for (const file of ['packages/observability/src/x.ts', 'apps/api/src/x.ts']) {
      for (const mod of ['pg', 'pg-pool', 'kysely']) {
        const messages = await messagesFor(file, `import x from '${mod}';`);
        expect(messages, `${file} → ${mod}`).toEqual([
          expect.stringMatching(/Only packages\/db may talk to PostgreSQL/),
        ]);
      }
    }
  });

  it('keeps @clickhouse/client inside packages/clickhouse', async () => {
    const code = "import { createClient } from '@clickhouse/client';";
    expect(await messagesFor('packages/clickhouse/src/client.ts', code)).toEqual([]);
    for (const file of ['packages/db/src/x.ts', 'apps/sink/src/x.ts']) {
      expect(await messagesFor(file, code), file).toEqual([
        expect.stringMatching(/Only packages\/clickhouse may talk to ClickHouse/),
      ]);
    }
    expect(await messagesFor('packages/clickhouse/src/x.ts', "import pg from 'pg';")).toEqual([
      expect.stringMatching(/Only packages\/db/),
    ]);
  });

  it('keeps the Redis client inside packages/redis', async () => {
    const code = "import { createClient } from '@redis/client';";
    expect(await messagesFor('packages/redis/src/client.ts', code)).toEqual([]);
    for (const file of ['packages/db/src/x.ts', 'packages/log/src/x.ts', 'apps/ingest/src/x.ts']) {
      for (const mod of ['@redis/client', 'redis', 'ioredis']) {
        expect(await messagesFor(file, `import x from '${mod}';`), `${file} → ${mod}`).toEqual([
          expect.stringMatching(/Only packages\/redis may talk to Redis/),
        ]);
      }
    }
    expect(await messagesFor('packages/redis/src/x.ts', "import pg from 'pg';")).toEqual([
      expect.stringMatching(/Only packages\/db/),
    ]);
  });

  it('keeps decimal.js inside packages/domain, which configures its precision', async () => {
    const code = "import { Decimal } from 'decimal.js';";
    for (const file of [
      'packages/db/src/x.ts',
      'packages/clickhouse/src/x.ts',
      'packages/contracts/src/x.ts',
      'apps/worker/src/x.ts',
    ]) {
      expect(await messagesFor(file, code), file).toEqual([
        expect.stringMatching(/Use Decimal from @meterline\/domain/),
      ]);
    }
    expect(await messagesFor('packages/domain/src/money/decimal.ts', code)).toEqual([]);
  });

  it('forbids packages from importing apps and apps from importing each other', async () => {
    const code = "import { x } from '@meterline/worker';";
    for (const file of [
      'packages/db/src/x.ts',
      'packages/clickhouse/src/x.ts',
      'packages/log/src/x.ts',
    ]) {
      expect(await messagesFor(file, code), file).toEqual([
        expect.stringMatching(/Packages never import apps/),
      ]);
    }
    expect(await messagesFor('apps/api/src/x.ts', code)).toEqual([
      expect.stringMatching(/Apps do not import other apps/),
    ]);
    expect(await messagesFor('apps/api/src/x.ts', "import { x } from '@meterline/db';")).toEqual(
      [],
    );
  });
});

describe('money rules (tech spec §3, ADR-004)', () => {
  const file = 'packages/domain/src/money/x.ts';

  it.each([
    ['number type', 'export function f(a: string): number { return 0 as never; }'],
    ['float literal', "export const half = 0.5; export const s = '0.5';"],
    ['parseFloat', "export const v = parseFloat('1');"],
    ['Number()', "export const v = Number('1');"],
    ['Number.parseInt', "export const v = Number.parseInt('1');"],
    [
      'Decimal.toNumber',
      'declare const d: { toNumber(): unknown }; export const v = d.toNumber();',
    ],
  ])('rejects %s', async (_name, code) => {
    const messages = await messagesFor(file, code);
    expect(messages).toEqual([expect.stringMatching(/never uses JavaScript numbers/)]);
  });

  it('accepts bigint, strings and integer literals', async () => {
    const code =
      "export const cents: bigint = 10n; export const s = '0.000002'; export const e = 2;";
    expect(await messagesFor(file, code)).toEqual([]);
  });

  it('does not apply outside money and pricing', async () => {
    expect(
      await messagesFor('packages/domain/src/periods/x.ts', 'export const n: number = 1.5;'),
    ).toEqual([]);
  });
});

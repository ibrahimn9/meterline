// Architecture and money rules for ESLint, kept apart from eslint.config.js so a unit test
// (eslint-rules.test.ts) can prove each rule fires. Sources: technical specification
// §2 (import boundaries) and §3 (money conventions), ADR-004, NFR-COR-05, NFR-MNT-01.

import type { Linter } from 'eslint';

const APPS = ['ingest', 'api', 'sink', 'worker', 'dashboard'] as const;

interface Pattern {
  regex: string;
  message: string;
}

const noAppImports = (message: string): Pattern => ({
  regex: `^@meterline/(${APPS.join('|')})(/|$)`,
  message,
});

const ONLY_DB =
  'Only packages/db may talk to PostgreSQL (tech spec §2). Use withTenantTx / withSystemTx.';
const ONLY_CLICKHOUSE = 'Only packages/clickhouse may talk to ClickHouse (tech spec §2).';
const ONLY_REDIS = 'Only packages/redis may talk to Redis.';

const pgDrivers: Pattern = { regex: '^(pg|pg-[a-z-]+|kysely)(/|$)', message: ONLY_DB };
const chClient: Pattern = { regex: '^@clickhouse/', message: ONLY_CLICKHOUSE };
const redisClient: Pattern = { regex: '^(@redis/|redis$|ioredis$)', message: ONLY_REDIS };
const decimalJs: Pattern = {
  regex: '^decimal\\.js(/|$)',
  message:
    "Use Decimal from @meterline/domain: decimal.js's own default precision is 20 digits, not 40 (ADR-004).",
};
const packagesNotApps = noAppImports('Packages never import apps (tech spec §2).');
const appsNotApps = noAppImports('Apps do not import other apps; share code through packages.');

const restrict = (patterns: Pattern[]): Linter.RulesRecord => ({
  'no-restricted-imports': ['error', { patterns }],
});

/**
 * One `no-restricted-imports` entry per scope. ESLint does not merge options of the same rule
 * across config objects (the last match wins), so every scope lists its full pattern set and the
 * scopes do not overlap.
 */
export const boundaryConfigs: Linter.Config[] = [
  {
    name: 'meterline/boundaries/domain',
    files: ['packages/domain/src/**'],
    rules: restrict([
      {
        regex: '^(?!\\.{1,2}/|decimal\\.js$)',
        message:
          'packages/domain is pure: it imports only its own files and decimal.js (tech spec §2, NFR-MNT-01).',
      },
    ]),
  },
  {
    name: 'meterline/boundaries/db',
    files: ['packages/db/**'],
    rules: restrict([chClient, redisClient, decimalJs, packagesNotApps]),
  },
  {
    name: 'meterline/boundaries/clickhouse',
    files: ['packages/clickhouse/**'],
    rules: restrict([pgDrivers, redisClient, decimalJs, packagesNotApps]),
  },
  {
    name: 'meterline/boundaries/redis',
    files: ['packages/redis/**'],
    rules: restrict([pgDrivers, chClient, decimalJs, packagesNotApps]),
  },
  {
    name: 'meterline/boundaries/other-packages',
    files: ['packages/**'],
    ignores: [
      'packages/domain/src/**',
      'packages/db/**',
      'packages/clickhouse/**',
      'packages/redis/**',
    ],
    rules: restrict([pgDrivers, chClient, redisClient, decimalJs, packagesNotApps]),
  },
  {
    name: 'meterline/boundaries/apps',
    files: ['apps/**'],
    rules: restrict([pgDrivers, chClient, redisClient, decimalJs, appsNotApps]),
  },
];

const MONEY = 'Money and pricing code never uses JavaScript numbers (ADR-004, NFR-COR-05).';

export const moneyConfigs: Linter.Config[] = [
  {
    name: 'meterline/money',
    files: ['packages/domain/src/money/**', 'packages/domain/src/pricing/**'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'TSNumberKeyword',
          message: `${MONEY} Use Decimal, Money, Quantity or bigint.`,
        },
        {
          selector: 'Literal[raw=/^[0-9]*\\.[0-9]/]',
          message: `${MONEY} Write decimals as strings.`,
        },
        { selector: "CallExpression[callee.name='parseFloat']", message: MONEY },
        { selector: "CallExpression[callee.name='Number']", message: MONEY },
        {
          selector:
            "CallExpression[callee.object.name='Number'][callee.property.name=/^(parseFloat|parseInt)$/]",
          message: MONEY,
        },
        { selector: "CallExpression[callee.property.name='toNumber']", message: MONEY },
      ],
    },
  },
];

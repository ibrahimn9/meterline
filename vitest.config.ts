import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['{apps,packages,tooling,correctness}/**/*.test.ts'],
          exclude: ['**/node_modules/**', '**/*.int.test.ts'],
        },
      },
      {
        test: {
          name: 'integration',
          include: ['{apps,packages}/**/*.int.test.ts'],
          exclude: ['**/node_modules/**'],
          globalSetup: [
            'packages/db/test/global-setup.ts',
            'packages/clickhouse/test/global-setup.ts',
            'packages/log/test/global-setup.ts',
            'packages/redis/test/global-setup.ts',
          ],
          testTimeout: 30_000,
          hookTimeout: 120_000,
        },
      },
    ],
    coverage: {
      provider: 'v8',
      // Unit coverage gates the pure domain; the other packages are covered by integration tests.
      include: ['packages/domain/src/**/*.ts'],
      reporter: ['text-summary', 'text'],
      // NFR-MNT-02: at least 90% of lines in the pricing and invoicing domain.
      thresholds: {
        'packages/domain/src/**': { lines: 90, statements: 90, functions: 90, branches: 90 },
      },
    },
  },
});

// `pnpm db:migrate`: applies pending migrations with DATABASE_MIGRATE_URL and keeps the login
// roles' passwords in step with DATABASE_URL and DATABASE_SYSTEM_URL.
import { createLogger, envSchema, loadEnv } from '@meterline/observability';

import { migrate } from '../migrate.ts';

const env = loadEnv(
  envSchema('DATABASE_MIGRATE_URL', 'DATABASE_URL', 'DATABASE_SYSTEM_URL', 'LOG_LEVEL'),
);
const log = createLogger({ service: 'migrate', level: env.LOG_LEVEL });

function loginPassword(url: string, role: string, variable: string): string {
  const parsed = new URL(url);
  if (decodeURIComponent(parsed.username) !== role) {
    throw new Error(`${variable} must log in as ${role}`);
  }
  return decodeURIComponent(parsed.password);
}

try {
  const result = await migrate({
    migrateUrl: env.DATABASE_MIGRATE_URL,
    appPassword: loginPassword(env.DATABASE_URL, 'meterline_app', 'DATABASE_URL'),
    systemPassword: loginPassword(
      env.DATABASE_SYSTEM_URL,
      'meterline_system',
      'DATABASE_SYSTEM_URL',
    ),
    onApplied: (name) => {
      log.info({ migration: name }, 'migration applied');
    },
  });
  log.info(
    { applied: result.applied.length, alreadyApplied: result.alreadyApplied },
    'database is up to date',
  );
} catch (error) {
  log.error({ err: error }, 'migration failed');
  process.exitCode = 1;
}

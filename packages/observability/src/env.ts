import { z } from 'zod';

const postgresUrl = z.url({ protocol: /^postgres(ql)?$/, error: 'must be a postgres:// URL' });
const httpUrl = z.url({ protocol: /^https?$/, error: 'must be an http(s):// URL' });
const positiveInt = z.coerce.number().int().positive();

/**
 * Every configuration variable of tech spec §4, validated once at startup (NFR-DEP-04).
 * Each process picks the ones it uses with {@link envSchema}.
 */
export const envFields = {
  DATABASE_URL: postgresUrl,
  DATABASE_SYSTEM_URL: postgresUrl,
  DATABASE_MIGRATE_URL: postgresUrl,
  CLICKHOUSE_URL: httpUrl,
  CLICKHOUSE_USER: z.string().min(1),
  CLICKHOUSE_PASSWORD: z.string(),
  // Not in tech spec §4: the database the compose stack creates (infra/compose, CLICKHOUSE_DB).
  CLICKHOUSE_DB: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
    .default('meterline'),
  REDPANDA_BROKERS: z
    .string()
    .min(1)
    .transform((value) => value.split(',').map((broker) => broker.trim())),
  REDIS_URL: z.url({ protocol: /^rediss?$/, error: 'must be a redis:// URL' }),
  // v1 never touches live money (CLAUDE.md §6, ADR-010).
  STRIPE_SECRET_KEY: z
    .string()
    .startsWith('sk_test_', 'must be a Stripe test-mode key (sk_test_…)'),
  STRIPE_WEBHOOK_SECRET: z.string().startsWith('whsec_', 'must start with whsec_'),
  APP_MASTER_KEY: z.base64().refine((value) => Buffer.from(value, 'base64').length === 32, {
    error: 'must be 32 random bytes, base64-encoded',
  }),
  SMOKESCREEN_URL: httpUrl,
  PUBLIC_API_URL: httpUrl,
  PUBLIC_APP_URL: httpUrl,
  // Not in tech spec §4: the HTTP port of ingest and api, and the instance count that divides
  // the rate limit when Redis is down (LLD 3 §2.2: "rate / instance_count").
  PORT: positiveInt.default(3000),
  INGEST_INSTANCES: positiveInt.default(1),
  INGEST_MAX_BATCH: positiveInt.default(1000),
  INGEST_MAX_BODY_BYTES: positiveInt.default(2_097_152),
  SINK_MAX_BATCH: positiveInt.default(5000),
  SINK_MAX_WAIT_MS: positiveInt.default(250),
  // Not in tech spec §4 (NFR-OBS-01): the port of the process's Prometheus /metrics server, kept
  // off the public ports because ingest's series carry tenant ids. Unset: no metrics server.
  METRICS_PORT: positiveInt.optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
} as const;

export type EnvField = keyof typeof envFields;

/** The schema of a process's configuration: the listed variables, all required unless defaulted. */
export function envSchema<K extends EnvField>(
  ...keys: K[]
): z.ZodObject<Pick<typeof envFields, K>> {
  const shape = Object.fromEntries(keys.map((key) => [key, envFields[key]])) as Pick<
    typeof envFields,
    K
  >;
  return z.object(shape);
}

export interface LoadEnvOptions {
  source?: Record<string, string | undefined>;
  /** Called with a printable report on invalid config; must not return. */
  onInvalid?: (report: string) => never;
}

function exitProcess(report: string): never {
  process.stderr.write(`${report}\n`);
  process.exit(1);
}

/**
 * Parses the environment or stops the process. The report names variables and rules only, never
 * values, because values are secrets.
 */
export function loadEnv<S extends z.ZodType>(
  schema: S,
  { source = process.env, onInvalid = exitProcess }: LoadEnvOptions = {},
): z.output<S> {
  // An empty variable means "not set", so defaults apply and required ones are reported missing.
  const input = Object.fromEntries(Object.entries(source).filter(([, value]) => value !== ''));
  const result = schema.safeParse(input);
  if (result.success) return result.data;

  const lines = result.error.issues.map((issue) => {
    const name = issue.path.map(String).join('.') || '(root)';
    const missing = issue.code === 'invalid_type' && !(name in input);
    return `  ${name}: ${missing ? 'is required' : issue.message}`;
  });
  return onInvalid(['Invalid configuration:', ...lines].join('\n'));
}

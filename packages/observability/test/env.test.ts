import { describe, expect, it, vi } from 'vitest';

import { envSchema, loadEnv } from '../src/index.ts';

class InvalidConfig extends Error {}

function load(schema: Parameters<typeof loadEnv>[0], source: Record<string, string | undefined>) {
  return loadEnv(schema, {
    source,
    onInvalid: (report) => {
      throw new InvalidConfig(report);
    },
  });
}

function reportFor(schema: Parameters<typeof loadEnv>[0], source: Record<string, string>): string {
  try {
    load(schema, source);
  } catch (error) {
    if (error instanceof InvalidConfig) return error.message;
    throw error;
  }
  throw new Error('expected invalid configuration');
}

const masterKey = Buffer.alloc(32, 7).toString('base64');

describe('loadEnv', () => {
  it('parses, coerces and applies defaults', () => {
    const schema = envSchema('DATABASE_URL', 'REDPANDA_BROKERS', 'SINK_MAX_BATCH', 'LOG_LEVEL');
    const env = load(schema, {
      DATABASE_URL: 'postgres://meterline_app:pw@localhost:5432/meterline',
      REDPANDA_BROKERS: 'a:9092, b:9092',
      SINK_MAX_BATCH: '2500',
      UNRELATED: 'ignored',
    });
    expect(env).toEqual({
      DATABASE_URL: 'postgres://meterline_app:pw@localhost:5432/meterline',
      REDPANDA_BROKERS: ['a:9092', 'b:9092'],
      SINK_MAX_BATCH: 2500,
      LOG_LEVEL: 'info',
    });
  });

  it('treats empty variables as unset', () => {
    const report = reportFor(envSchema('DATABASE_URL', 'LOG_LEVEL'), {
      DATABASE_URL: '',
      LOG_LEVEL: '',
    });
    expect(report).toBe('Invalid configuration:\n  DATABASE_URL: is required');
  });

  it('accepts only Stripe test-mode keys', () => {
    const schema = envSchema('STRIPE_SECRET_KEY');
    expect(load(schema, { STRIPE_SECRET_KEY: 'sk_test_123' })).toEqual({
      STRIPE_SECRET_KEY: 'sk_test_123',
    });
    const report = reportFor(schema, { STRIPE_SECRET_KEY: 'sk_live_supersecret' });
    expect(report).toContain('STRIPE_SECRET_KEY: must be a Stripe test-mode key');
    expect(report).not.toContain('supersecret');
  });

  it('reports every invalid variable by name and never echoes values', () => {
    const schema = envSchema(
      'DATABASE_URL',
      'REDIS_URL',
      'APP_MASTER_KEY',
      'STRIPE_WEBHOOK_SECRET',
      'INGEST_MAX_BATCH',
      'LOG_LEVEL',
    );
    const report = reportFor(schema, {
      DATABASE_URL: 'mysql://user:topsecret@db/x',
      REDIS_URL: 'http://cache-secret',
      APP_MASTER_KEY: Buffer.alloc(16).toString('base64'),
      STRIPE_WEBHOOK_SECRET: 'short-secret',
      INGEST_MAX_BATCH: '-5',
      LOG_LEVEL: 'loud',
    });
    expect(
      report
        .split('\n')
        .slice(1)
        .map((line) => line.trim().split(':')[0]),
    ).toEqual([
      'DATABASE_URL',
      'REDIS_URL',
      'APP_MASTER_KEY',
      'STRIPE_WEBHOOK_SECRET',
      'INGEST_MAX_BATCH',
      'LOG_LEVEL',
    ]);
    for (const value of ['topsecret', 'cache-secret', 'short-secret', 'loud"']) {
      expect(report).not.toContain(value);
    }
  });

  it('accepts a 32-byte base64 master key', () => {
    expect(load(envSchema('APP_MASTER_KEY'), { APP_MASTER_KEY: masterKey })).toEqual({
      APP_MASTER_KEY: masterKey,
    });
  });

  it('exits the process with code 1 by default', () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new InvalidConfig('exit');
    });
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(() => loadEnv(envSchema('REDIS_URL'), { source: {} })).toThrow(InvalidConfig);
      expect(exit).toHaveBeenCalledWith(1);
      expect(write).toHaveBeenCalledWith('Invalid configuration:\n  REDIS_URL: is required\n');
    } finally {
      exit.mockRestore();
      write.mockRestore();
    }
  });
});

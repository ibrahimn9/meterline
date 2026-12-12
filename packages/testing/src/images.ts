/**
 * Images used by Testcontainers. They must match infra/compose/docker-compose.yml so tests run
 * against the same versions as the dev stack (and each image is downloaded once);
 * test/images.test.ts enforces it.
 */
export const IMAGES = {
  postgres: 'postgres:18.7-alpine',
  clickhouse: 'clickhouse/clickhouse-server:26.8.62.8-alpine',
  redpanda: 'redpandadata/redpanda:v26.2.8',
  redis: 'redis:8.8.6-alpine',
  smokescreen: 'ghcr.io/stripe/smokescreen:v1.0.1',
} as const;

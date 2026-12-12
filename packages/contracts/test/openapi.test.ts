import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { buildOpenApi, OPERATIONS } from '../src/index.ts';

const root = new URL('../../../', import.meta.url);
const lldSpec = new URL('system-design/03-lld/06-api-specification.md', root);

describe('OpenAPI document (LLD 6, NFR-DX-02)', () => {
  it('is checked in as generated: run `pnpm openapi:generate` after changing the registry', () => {
    const checkedIn: unknown = JSON.parse(
      readFileSync(new URL('packages/contracts/openapi.json', root), 'utf8'),
    );
    expect(checkedIn).toEqual(buildOpenApi());
  });

  it('has unique operation ids and one operation per method and path', () => {
    const ids = OPERATIONS.map((op) => op.operationId);
    expect(new Set(ids).size).toBe(ids.length);
    const routes = OPERATIONS.map((op) => `${op.method} ${op.path}`);
    expect(new Set(routes).size).toBe(routes.length);
  });

  it.each(OPERATIONS.map((op) => [op.operationId, op] as const))(
    '%s: its examples are valid against its own schemas',
    (_id, op) => {
      if (op.body !== undefined)
        expect(op.body.schema.safeParse(op.body.example).error).toBeUndefined();
      for (const response of Object.values(op.responses)) {
        expect(response.schema.safeParse(response.example).error).toBeUndefined();
      }
      for (const parameter of op.parameters ?? []) {
        if (parameter.example !== undefined && parameter.in === 'path') {
          expect(parameter.schema.safeParse(parameter.example).error).toBeUndefined();
        }
      }
    },
  );

  // The public repository is published without system-design/; the check runs where it exists.
  it.runIf(existsSync(lldSpec))('documents only endpoints listed in LLD 6 §2, under /v1', () => {
    const lld = readFileSync(lldSpec, 'utf8');
    const listed = new Set<string>();
    for (const line of lld.split('\n')) {
      const row = /^\| ([A-Z, ]+) \| (`[^|]+`) \|/.exec(line);
      if (row === null) continue;
      const methods = (row[1] ?? '').split(',').map((m) => m.trim().toLowerCase());
      const paths = [...(row[2] ?? '').matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? '');
      for (const method of methods) {
        for (const path of paths) listed.add(`${method} /v1${path.replaceAll(/\{[^}]+\}/g, '{}')}`);
      }
    }
    expect(listed.size).toBeGreaterThan(40);
    const unlisted = OPERATIONS.filter((op) => op.tag !== 'Health')
      .map((op) => `${op.method} ${op.path.replaceAll(/\{[^}]+\}/g, '{}')}`)
      .filter((route) => !listed.has(route));
    expect(unlisted).toEqual([]);
  });
});

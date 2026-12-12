import { OPERATIONS } from '@meterline/contracts';
import { RequestMethod } from '@nestjs/common';
import { describe, expect, it } from 'vitest';

import { API_CONTROLLERS } from '../src/app.ts';

// Nest's own metadata keys (@nestjs/common/constants): 'path' on classes and handlers, 'method'
// on handlers.
const PATH = 'path';
const METHOD = 'method';
const VERBS = new Map<number, string>([
  [RequestMethod.GET, 'get'],
  [RequestMethod.POST, 'post'],
  [RequestMethod.PATCH, 'patch'],
  [RequestMethod.DELETE, 'delete'],
]);

function joinPath(prefix: string, path: string): string {
  return `/${[prefix, path].filter((p) => p !== '' && p !== '/').join('/')}`;
}

/** ':code' and '{code}' alike, so parameter names do not have to match. */
function shape(path: string): string {
  return path.replaceAll(/:[A-Za-z_]+/g, '{}').replaceAll(/\{[A-Za-z_]+\}/g, '{}');
}

function servedRoutes(): string[] {
  const routes: string[] = [];
  for (const controller of API_CONTROLLERS) {
    const prefix = String(Reflect.getMetadata(PATH, controller) ?? '');
    const proto = controller.prototype as unknown as Record<string, unknown>;
    for (const name of Object.getOwnPropertyNames(proto)) {
      const handler = proto[name];
      if (name === 'constructor' || typeof handler !== 'function') continue;
      const method: unknown = Reflect.getMetadata(METHOD, handler);
      const path: unknown = Reflect.getMetadata(PATH, handler);
      if (typeof method !== 'number' || typeof path !== 'string') continue;
      const verb = VERBS.get(method) ?? `method ${String(method)}`;
      routes.push(`${verb} ${shape(joinPath(prefix, path))}`);
    }
  }
  return routes.sort();
}

describe('the api serves exactly the routes the OpenAPI registry documents (NFR-DX-02)', () => {
  it('matches route for route', () => {
    const documented = OPERATIONS.filter((op) => op.service === 'api')
      .map((op) => `${op.method} ${shape(op.path)}`)
      .sort();
    expect(servedRoutes()).toEqual(documented);
  });
});

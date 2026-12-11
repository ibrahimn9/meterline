import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { IMAGES } from '../src/index.ts';

describe('IMAGES', () => {
  it('pins the same tags as the dev compose stack', () => {
    const compose = readFileSync(
      new URL('../../../infra/compose/docker-compose.yml', import.meta.url),
      'utf8',
    );
    const composeImages = [...compose.matchAll(/^\s+image:\s*(\S+)\s*$/gm)].map((m) => m[1]);
    for (const image of Object.values(IMAGES)) {
      expect(composeImages).toContain(image);
    }
  });
});

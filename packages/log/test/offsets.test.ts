import { describe, expect, it } from 'vitest';

import { partitionsBehind } from '../src/index.ts';

describe('partitionsBehind (LLD 3 §4 barrier test)', () => {
  it('is empty when every watermark has reached its target', () => {
    const targets = new Map([
      [0, 10n],
      [1, 0n],
    ]);
    expect(partitionsBehind(new Map([[0, 10n]]), targets)).toEqual([]);
    expect(
      partitionsBehind(
        new Map([
          [0, 12n],
          [1, 3n],
        ]),
        targets,
      ),
    ).toEqual([]);
  });

  it('lists partitions below their target, a missing watermark counting as 0', () => {
    const targets = new Map([
      [2, 5n],
      [0, 10n],
      [1, 1n],
    ]);
    expect(
      partitionsBehind(
        new Map([
          [0, 9n],
          [1, 1n],
        ]),
        targets,
      ),
    ).toEqual([0, 2]);
  });

  it('ignores watermarks of partitions that have no target', () => {
    expect(partitionsBehind(new Map([[7, 0n]]), new Map())).toEqual([]);
  });
});

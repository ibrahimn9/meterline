import { describe, expect, it } from 'vitest';

import { stringifyExact } from '../src/http/json.ts';

describe('stringifyExact', () => {
  it('writes bigints as exact JSON integers', () => {
    expect(stringifyExact({ a: 12345678901234567890n, b: -5n, c: [1n] })).toBe(
      '{"a":12345678901234567890,"b":-5,"c":[1]}',
    );
  });

  it('leaves strings that look like a marked bigint as strings', () => {
    const names = ['\u0000bigint:5', 'bigint:5', '"5"'];
    for (const name of names) {
      expect(JSON.parse(stringifyExact({ name, n: 1n }))).toEqual({ name, n: 1 });
    }
  });
});

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  exceedsDepth,
  isJsonObject,
  isRawJson,
  parseJsonKeepingNumbers,
  truncateUtf8,
  utf8Length,
} from '../src/index.ts';

describe('parseJsonKeepingNumbers', () => {
  it('keeps number text that a double would change, and only that', () => {
    const value = parseJsonKeepingNumbers('{"a":0.30000000000000001,"b":5,"c":[1e2,-0,1.0]}');
    expect(JSON.stringify(value)).toBe('{"a":0.30000000000000001,"b":5,"c":[1e2,-0,1.0]}');
    expect(isJsonObject(value) && value.b).toBe(5);
    expect(isJsonObject(value) && isRawJson(value.a)).toBe(true);
  });

  it('throws on invalid JSON, like JSON.parse', () => {
    expect(() => parseJsonKeepingNumbers('{"a":')).toThrow(SyntaxError);
  });

  it('refuses a hostile 100,000-level body as invalid JSON, not a stack overflow', () => {
    const deep = `${'['.repeat(100_000)}${']'.repeat(100_000)}`;
    expect(() => parseJsonKeepingNumbers(deep)).toThrow(new SyntaxError('JSON nests too deeply'));
  });

  it('round-trips any decimal of up to 38 integer and 20 fractional digits exactly', () => {
    fc.assert(
      fc.property(fc.stringMatching(/^-?(0|[1-9]\d{0,37})(\.\d{1,20})?$/), (number) => {
        const text = `{"q":${number}}`;
        expect(JSON.stringify(parseJsonKeepingNumbers(text))).toBe(text);
      }),
    );
  });

  it('means the same as JSON.parse for any JSON value', () => {
    fc.assert(
      fc.property(fc.json(), (text) => {
        const kept = JSON.stringify(parseJsonKeepingNumbers(text));
        expect(JSON.parse(kept)).toStrictEqual(JSON.parse(text));
      }),
    );
  });
});

describe('isJsonObject', () => {
  it.each([
    [{}, true],
    [[], false],
    [null, false],
    ['x', false],
    [JSON.rawJSON('1'), false],
  ])('%j → %s', (value, expected) => {
    expect(isJsonObject(value)).toBe(expected);
  });
});

describe('exceedsDepth', () => {
  it('counts objects and arrays, not scalars or preserved numbers', () => {
    expect(exceedsDepth(1, 0)).toBe(false);
    expect(exceedsDepth({}, 0)).toBe(true);
    expect(exceedsDepth({}, 1)).toBe(false);
    expect(exceedsDepth({ a: [JSON.rawJSON('1.0')] }, 2)).toBe(false);
    expect(exceedsDepth({ a: [[]] }, 2)).toBe(true);
  });
});

describe('truncateUtf8', () => {
  it('never cuts a character in half', () => {
    expect(truncateUtf8('aé', 2)).toBe('a');
    expect(truncateUtf8('a😀', 4)).toBe('a');
    expect(truncateUtf8('a😀', 5)).toBe('a😀');
  });

  it('returns a prefix within the limit for any string', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'grapheme' }), fc.nat(64), (text, max) => {
        const cut = truncateUtf8(text, max);
        expect(text.startsWith(cut)).toBe(true);
        expect(utf8Length(cut)).toBeLessThanOrEqual(max);
      }),
    );
  });
});

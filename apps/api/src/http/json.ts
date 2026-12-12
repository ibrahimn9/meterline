/**
 * JSON with exact integers: amounts in cents are bigints (ADR-004) and are written as JSON
 * integers with every digit, never through a JavaScript number.
 */

// A NUL cannot come from this API's own strings: request strings that reach a response are
// codes, decimal strings or ids, which all exclude control characters.
const MARK = '\u0000bigint:';
const MARKED = /"\\u0000bigint:(-?[0-9]+)"/g;

export function stringifyExact(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    typeof v === 'bigint' ? `${MARK}${v.toString()}` : v,
  ).replace(MARKED, '$1');
}

/**
 * JSON with exact integers: amounts in cents are bigints (ADR-004) and are written as JSON
 * integers with every digit, never through a JavaScript number.
 */
import { randomUUID } from 'node:crypto';

export function stringifyExact(value: unknown): string {
  // A fresh marker per call: a string from a request (a customer name, say) cannot predict it,
  // so no string can be turned into a number.
  const mark = `bigint:${randomUUID()}:`;
  const marked = new RegExp(`"${mark}(-?[0-9]+)"`, 'g');
  return JSON.stringify(value, (_key, v: unknown) =>
    typeof v === 'bigint' ? `${mark}${v.toString()}` : v,
  ).replace(marked, '$1');
}

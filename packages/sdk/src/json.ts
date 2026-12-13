/**
 * JSON with exact numbers. A JavaScript number holds about 15 significant digits, and ingest
 * counts a quoted number as text (FR-MET-04), so a value such as 12345678901234567891 must leave
 * as unquoted number text (ADR-004 on the server side).
 */
const JSON_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;

/** Number text sent as is, without passing through a JavaScript number. */
export class RawNumber {
  readonly text: string;

  constructor(text: string) {
    if (!JSON_NUMBER.test(text)) throw new TypeError(`not a JSON number: ${text}`);
    this.text = text;
  }
}

/** `rawNumber('0.1')` is sent as 0.1 exactly, `rawNumber('1e30')` as 1e30. */
export function rawNumber(text: string): RawNumber {
  return new RawNumber(text);
}

/** JSON.stringify that writes RawNumber and bigint values as unquoted number text. */
export function stringify(value: unknown): string {
  const raw: string[] = [];
  const token = `__meterline_raw_${Math.random().toString(36).slice(2)}_`;
  const text = JSON.stringify(value, (_key, v: unknown) => {
    if (v instanceof RawNumber) {
      raw.push(v.text);
      return `${token}${String(raw.length - 1)}`;
    }
    if (typeof v === 'bigint') {
      raw.push(v.toString());
      return `${token}${String(raw.length - 1)}`;
    }
    return v;
  });
  if (raw.length === 0) return text;
  return text.replace(new RegExp(`"${token}(\\d+)"`, 'g'), (_m, i: string) => raw[Number(i)] ?? '');
}

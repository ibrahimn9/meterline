/**
 * JSON parsing that keeps the source text of every number a double cannot hold exactly.
 *
 * ClickHouse reads quantities from the stored `props` text with `toDecimal128OrNull(JSONExtractRaw…)`
 * (LLD 2 §4.1), and `props` must be exactly what was accepted (LLD 3 §2.5). A plain
 * `JSON.parse` + `JSON.stringify` round trip would turn 0.30000000000000001 into 0.3 and
 * 12345678901234567891 into 12345678901234567000 before anything is billed.
 */

/** What `JSON.rawJSON` returns: serialized verbatim by `JSON.stringify`. */
export interface RawJson {
  readonly rawJSON: string;
}

// ES2025 JSON.parse source text access and JSON.rawJSON (Node 21+); TypeScript's es2024 lib lacks them.
declare global {
  interface JSON {
    parse(
      text: string,
      reviver: (
        this: unknown,
        key: string,
        value: unknown,
        context: { source?: string },
      ) => unknown,
    ): unknown;
    rawJSON(text: string): RawJson;
    isRawJSON(value: unknown): value is RawJson;
  }
}

/**
 * Parses JSON text; throws SyntaxError on invalid input, like JSON.parse, and also when the text
 * nests too deeply. V8 walks a reviver recursively and overflows the stack after 1,000–3,000
 * levels; a valid ingest body nests at most 8, so such a body is refused as invalid JSON (400)
 * rather than escaping as a RangeError.
 */
export function parseJsonKeepingNumbers(text: string): unknown {
  try {
    return JSON.parse(text, (_key: string, value: unknown, context: { source?: string }) =>
      typeof value === 'number' && context.source !== undefined && String(value) !== context.source
        ? JSON.rawJSON(context.source)
        : value,
    );
  } catch (error) {
    if (error instanceof RangeError)
      throw new SyntaxError('JSON nests too deeply', { cause: error });
    throw error;
  }
}

export function isRawJson(value: unknown): value is RawJson {
  return JSON.isRawJSON(value);
}

/** A JSON object (not an array, not null, not a preserved number). */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !isRawJson(value);
}

/**
 * True if `value` nests objects or arrays deeper than `limit` (`{}` is depth 1). Stops as soon as
 * the limit is passed, so a hostile, very deep body cannot exhaust the stack.
 */
export function exceedsDepth(value: unknown, limit: number): boolean {
  if (typeof value !== 'object' || value === null || isRawJson(value)) return false;
  if (limit === 0) return true;
  const children: unknown[] = Array.isArray(value) ? value : Object.values(value);
  return children.some((child) => exceedsDepth(child, limit - 1));
}

const encoder = new TextEncoder();

export function utf8Length(text: string): number {
  return encoder.encode(text).length;
}

/** The longest prefix of `text` that fits in `maxBytes` of UTF-8, never splitting a character. */
export function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  // Step back over continuation bytes (10xxxxxx) to the start of the cut character.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

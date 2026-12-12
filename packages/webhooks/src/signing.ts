import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** Standard Webhooks v1 (ADR-008, LLD 5 §B.3). */
const PREFIX = 'whsec_';

/** `whsec_` + base64 of 32 random bytes. */
export function generateSecret(bytes: Buffer = randomBytes(32)): string {
  if (bytes.length !== 32) throw new RangeError('a webhook secret is 32 bytes');
  return PREFIX + bytes.toString('base64');
}

function secretKey(secret: string): Buffer {
  if (!secret.startsWith(PREFIX)) throw new TypeError('a webhook secret starts with whsec_');
  return Buffer.from(secret.slice(PREFIX.length), 'base64');
}

export interface SignedContent {
  /** The `webhook-id` header: `msg_<message uuid>`, the same for every retry. */
  msgId: string;
  /** Unix seconds of this attempt. */
  timestamp: number;
  /** The body exactly as sent. */
  body: string;
}

/** `v1,` + base64(HMAC-SHA256(secret, `${msgId}.${timestamp}.${body}`)). */
export function sign(secret: string, content: SignedContent): string {
  const mac = createHmac('sha256', secretKey(secret))
    .update(`${content.msgId}.${String(content.timestamp)}.${content.body}`)
    .digest('base64');
  return `v1,${mac}`;
}

/** The headers of one attempt; during a rotation every valid secret signs (space-separated). */
export function webhookHeaders(
  secrets: readonly string[],
  content: SignedContent,
): Record<string, string> {
  if (secrets.length === 0) throw new RangeError('an endpoint needs at least one secret');
  return {
    'webhook-id': content.msgId,
    'webhook-timestamp': String(content.timestamp),
    'webhook-signature': secrets.map((secret) => sign(secret, content)).join(' '),
    'content-type': 'application/json',
    'user-agent': 'Meterline-Webhooks/1',
  };
}

export const RECEIVER_TOLERANCE_SECONDS = 300;

/**
 * What a receiver does (LLD 5 §B.7): any `v1` signature made with the secret matches, compared in
 * constant time, and the timestamp is within 5 minutes. Used by the tests and the docs example.
 */
export function verifySignature(
  secret: string,
  headers: { id: string; timestamp: string; signature: string },
  body: string,
  nowSeconds: number,
): boolean {
  const timestamp = Number(headers.timestamp);
  if (!Number.isInteger(timestamp)) return false;
  if (Math.abs(nowSeconds - timestamp) > RECEIVER_TOLERANCE_SECONDS) return false;
  const expected = Buffer.from(sign(secret, { msgId: headers.id, timestamp, body }));
  return headers.signature.split(' ').some((candidate) => {
    const given = Buffer.from(candidate);
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

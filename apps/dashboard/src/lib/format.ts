/**
 * Content rules of UI/UX 3 §5 and 5 (money and number cells). Amounts arrive as decimal strings
 * ("1234.50") and are formatted as text: no amount passes through a JavaScript number (ADR-004).
 */

const MINUS = '−';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function group(digits: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function split(value: string): { negative: boolean; whole: string; fraction: string } {
  const negative = value.startsWith('-');
  const [whole = '0', fraction = ''] = (negative ? value.slice(1) : value).split('.');
  return { negative, whole: whole.replace(/^0+(?=\d)/, ''), fraction };
}

/** "€1,234.56", "−€12.00", "€0.00" from a decimal string with two decimals. */
export function money(amount: string): string {
  const { negative, whole, fraction } = split(amount);
  const cents = fraction.padEnd(2, '0').slice(0, 2);
  const isZero = /^0*$/.test(whole) && /^0*$/.test(cents);
  return `${negative && !isZero ? MINUS : ''}€${group(whole || '0')}.${cents}`;
}

/** Unit prices at their stored precision: trailing zeros trimmed, at least two decimals. */
export function unitPrice(amount: string): string {
  const { negative, whole, fraction } = split(amount);
  const trimmed = fraction.replace(/0+$/, '').padEnd(2, '0');
  return `${negative ? MINUS : ''}€${group(whole || '0')}.${trimmed}`;
}

/** Grouped digits; decimals only when non-zero, at most six shown (full value in `full`). */
export function quantity(value: string): { text: string; full: string } {
  const { negative, whole, fraction } = split(value);
  const significant = fraction.replace(/0+$/, '');
  const shown = significant.slice(0, 6);
  const sign = negative ? MINUS : '';
  const full = `${sign}${group(whole || '0')}${significant === '' ? '' : `.${significant}`}`;
  return {
    text: `${sign}${group(whole || '0')}${shown === '' ? '' : `.${shown}`}${
      significant.length > 6 ? '…' : ''
    }`,
    full,
  };
}

/** A count from the API (a JSON integer): grouped. */
export function count(n: number): string {
  return group(String(n));
}

const pad = (n: number) => String(n).padStart(2, '0');

/** "12 Dec 2026" (UTC: billing runs on UTC, UI/UX 1 §6). */
export function date(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getUTCDate())} ${MONTHS[d.getUTCMonth()] ?? ''} ${String(d.getUTCFullYear())}`;
}

/** "12 Dec 2026, 14:03 UTC". */
export function dateTime(iso: string): string {
  const d = new Date(iso);
  return `${date(iso)}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** "14:03:11" UTC, for logs. */
export function time(iso: string): string {
  const d = new Date(iso);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/** Local time for the `title` of a UTC timestamp. */
export function localTitle(iso: string): string {
  return new Date(iso).toLocaleString();
}

/**
 * "12 Nov – 12 Dec 2026"; the year is repeated only when the two differ. `end` is the exclusive
 * period end, shown as is: periods are half-open (BR-40).
 */
export function period(start: string, end: string): string {
  const s = new Date(start);
  const e = new Date(end);
  const short = (d: Date) => `${String(d.getUTCDate())} ${MONTHS[d.getUTCMonth()] ?? ''}`;
  return s.getUTCFullYear() === e.getUTCFullYear()
    ? `${short(s)} – ${short(e)} ${String(e.getUTCFullYear())}`
    : `${date(start)} – ${date(end)}`;
}

/** The exact half-open interval for detail views: "[12 Nov 2026 00:00, 12 Dec 2026 00:00) UTC". */
export function interval(start: string, end: string): string {
  const hm = (iso: string) => {
    const d = new Date(iso);
    return `${date(iso)} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  };
  return `[${hm(start)}, ${hm(end)}) UTC`;
}

/** Relative time for activity only ("3 min ago"), never for billing dates. */
export function ago(iso: string, nowMs: number): string {
  const seconds = Math.max(0, Math.round((nowMs - Date.parse(iso)) / 1000));
  if (seconds < 60) return `${String(seconds)} s ago`;
  if (seconds < 3600) return `${String(Math.floor(seconds / 60))} min ago`;
  if (seconds < 86_400) return `${String(Math.floor(seconds / 3600))} h ago`;
  return `${String(Math.floor(seconds / 86_400))} d ago`;
}

/** Time left until a moment ("in 23 h"), for key and secret overlaps. */
export function until(iso: string, nowMs: number): string {
  const seconds = Math.max(0, Math.round((Date.parse(iso) - nowMs) / 1000));
  if (seconds < 3600) return `in ${String(Math.max(1, Math.ceil(seconds / 60)))} min`;
  if (seconds < 172_800) return `in ${String(Math.floor(seconds / 3600))} h`;
  return `in ${String(Math.floor(seconds / 86_400))} d`;
}

/** "0193b2c4…7f2a": middle-truncated ids (UI/UX 5, copyable identifier). */
export function shortId(id: string): string {
  return id.length <= 14 ? id : `${id.slice(0, 8)}…${id.slice(-4)}`;
}

/** Euros typed by a person ("12,50", "12.5") as the API's decimal string, or null if invalid. */
export function parseEuros(input: string): string | null {
  const text = input.trim().replace(',', '.');
  if (!/^(0|[1-9][0-9]{0,17})(\.[0-9]{1,12})?$/.test(text)) return null;
  return text;
}

/** Euros as integer cents (for credit notes), exactly; null unless at most two decimals. */
export function centsOf(input: string): number | null {
  const text = parseEuros(input);
  if (text === null) return null;
  const [whole = '0', fraction = ''] = text.split('.');
  if (fraction.length > 2 || whole.length > 13) return null;
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
}

/** Integer cents as the API's two-decimal amount ("1234.05"), by integer arithmetic. */
export function amountOfCents(cents: number): string {
  const abs = Math.abs(cents);
  const text = `${String(Math.floor(abs / 100))}.${String(abs % 100).padStart(2, '0')}`;
  return cents < 0 ? `-${text}` : text;
}

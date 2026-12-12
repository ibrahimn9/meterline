/**
 * A minimal PDF 1.4 writer for invoices (FR-INV-10): text in the standard Helvetica fonts and
 * straight rules, nothing else. The standard fonts need no embedding, so the file stays small
 * and the writer needs no dependency. The output is deterministic: the same pages give the same
 * bytes (no creation date, no random file id).
 *
 * Text is WinAnsi-encoded, as the standard fonts expect: Latin-1 plus the euro sign and typographic
 * punctuation. Any other character is written as '?'.
 */

/** A4 in points. */
export const PAGE_WIDTH = 595.28;
export const PAGE_HEIGHT = 841.89;

export type FontName = 'regular' | 'bold';

/** Unicode code points WinAnsi places in 0x80–0x9F; the rest of 0xA0–0xFF is Latin-1. */
const WIN_ANSI_EXTRA: ReadonlyMap<number, number> = new Map([
  [0x20ac, 0x80], // €
  [0x201a, 0x82],
  [0x0192, 0x83],
  [0x201e, 0x84],
  [0x2026, 0x85], // …
  [0x2020, 0x86],
  [0x2021, 0x87],
  [0x02c6, 0x88],
  [0x2030, 0x89],
  [0x0160, 0x8a],
  [0x2039, 0x8b],
  [0x0152, 0x8c],
  [0x017d, 0x8e],
  [0x2018, 0x91],
  [0x2019, 0x92],
  [0x201c, 0x93],
  [0x201d, 0x94],
  [0x2022, 0x95],
  [0x2013, 0x96], // –
  [0x2014, 0x97], // —
  [0x02dc, 0x98],
  [0x2122, 0x99],
  [0x0161, 0x9a],
  [0x203a, 0x9b],
  [0x0153, 0x9c],
  [0x017e, 0x9e],
  [0x0178, 0x9f],
]);

/** WinAnsi bytes of `text`; characters the encoding lacks become '?'. */
export function winAnsi(text: string): number[] {
  const bytes: number[] = [];
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0x3f;
    if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff)) bytes.push(code);
    else bytes.push(WIN_ANSI_EXTRA.get(code) ?? 0x3f);
  }
  return bytes;
}

/** A PDF literal string: parentheses and backslashes escaped, bytes as Latin-1 characters. */
function literal(text: string): string {
  let out = '(';
  for (const byte of winAnsi(text)) {
    if (byte === 0x28 || byte === 0x29 || byte === 0x5c) out += '\\';
    out += String.fromCharCode(byte);
  }
  return `${out})`;
}

/**
 * Helvetica advance widths (per 1000 em) of the characters right-aligned columns use: digits,
 * separators, the hyphen as minus sign and the euro sign. Helvetica-Bold has the same widths for
 * all of them. Wider text is only ever left-aligned.
 */
const NUMERIC_WIDTHS: ReadonlyMap<string, number> = new Map([
  ...Array.from({ length: 10 }, (_, digit): [string, number] => [String(digit), 556]),
  ['.', 278],
  [',', 278],
  [' ', 278],
  ['-', 333],
  ['€', 556],
]);

/** Width in points of numeric text, for right alignment; any other character counts as a digit. */
export function numericWidth(text: string, size: number): number {
  let units = 0;
  for (const char of text) units += NUMERIC_WIDTHS.get(char) ?? 556;
  return (units * size) / 1000;
}

function num(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

export class PdfPage {
  private readonly ops: string[] = [];

  text(x: number, y: number, text: string, size: number, font: FontName = 'regular'): this {
    this.ops.push(
      `BT /${font === 'bold' ? 'F2' : 'F1'} ${num(size)} Tf ${num(x)} ${num(y)} Td ${literal(text)} Tj ET`,
    );
    return this;
  }

  /** Numeric text whose right edge is at `right`. */
  textRight(right: number, y: number, text: string, size: number, font?: FontName): this {
    return this.text(right - numericWidth(text, size), y, text, size, font);
  }

  /** A grey (0 = black, 1 = white) horizontal or vertical rule. */
  rule(x1: number, y1: number, x2: number, y2: number, width = 0.5, grey = 0.75): this {
    this.ops.push(
      `q ${num(grey)} G ${num(width)} w ${num(x1)} ${num(y1)} m ${num(x2)} ${num(y2)} l S Q`,
    );
    return this;
  }

  /** The content stream, Latin-1: every character of `ops` is one byte. */
  content(): Buffer {
    return Buffer.from(this.ops.join('\n'), 'latin1');
  }
}

/** The document: catalog, page tree, two fonts, info, then each page and its content stream. */
export function renderPdf(pages: readonly PdfPage[], title: string): Buffer {
  if (pages.length === 0) throw new Error('a PDF needs at least one page');
  const objects: Buffer[] = [];
  const add = (body: Buffer | string): number => {
    objects.push(typeof body === 'string' ? Buffer.from(body, 'latin1') : body);
    return objects.length;
  };
  const pageIds = pages.map((_, i) => 6 + i * 2);
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add(
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${String(id)} 0 R`).join(' ')}] /Count ${String(pages.length)} >>`,
  );
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  add(`<< /Title ${literal(title)} /Producer (Meterline) >>`);
  for (const page of pages) {
    const contentId = objects.length + 2;
    add(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(PAGE_WIDTH)} ${num(PAGE_HEIGHT)}] ` +
        `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${String(contentId)} 0 R >>`,
    );
    const content = page.content();
    add(
      Buffer.concat([
        Buffer.from(`<< /Length ${String(content.length)} >>\nstream\n`, 'latin1'),
        content,
        Buffer.from('\nendstream', 'latin1'),
      ]),
    );
  }

  // The binary comment line tells transfer tools the file is not text (PDF 1.4 §3.4.1).
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let offset = chunks[0]?.length ?? 0;
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(offset);
    const chunk = Buffer.concat([
      Buffer.from(`${String(i + 1)} 0 obj\n`, 'latin1'),
      body,
      Buffer.from('\nendobj\n', 'latin1'),
    ]);
    chunks.push(chunk);
    offset += chunk.length;
  });
  // Each xref entry is exactly 20 bytes: 10-digit offset, 5-digit generation, type, CR LF.
  const xref =
    `xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f\r\n` +
    offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n\r\n`).join('') +
    `trailer\n<< /Size ${String(objects.length + 1)} /Root 1 0 R /Info 5 0 R >>\n` +
    `startxref\n${String(offset)}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(chunks);
}

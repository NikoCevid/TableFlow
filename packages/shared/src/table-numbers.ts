/**
 * Table numbers for "Dodaj još jedan" and "Dodaj više" (A-212). A number is a
 * free-form label ("7", "05", "A3", "Šank 1"); these helpers keep its format:
 * the text before the trailing digits stays, the digits keep their width
 * (05 → 06, 9 → 10, A3 → A4, 99 → 100).
 */

/** The longest table number (the CHECK on `tables.number`). */
export const TABLE_NUMBER_MAX_LENGTH = 16;
/** Tables "Dodaj više" makes at once. */
export const MAX_TABLES_PER_BATCH = 50;

interface Parsed {
  readonly prefix: string;
  /** null: the number has no trailing digits ("Šank"). */
  readonly value: bigint | null;
  readonly width: number;
}

function parse(number: string): Parsed {
  const match = /^(.*?)(\d+)$/u.exec(number);
  if (match === null) return { prefix: number, value: null, width: 0 };
  const digits = match[2] ?? '';
  return { prefix: match[1] ?? '', value: BigInt(digits), width: digits.length };
}

function format(prefix: string, value: bigint, width: number): string {
  return `${prefix}${value.toString().padStart(width, '0')}`;
}

/**
 * The number after `last` in the same format that is not `taken`: the first
 * free one (05 → 06, or 08 when 06 and 07 exist). Without trailing digits a
 * space and 2 are added ("Šank" → "Šank 2"). No table yet: "1". null when no
 * number of the format fits in TABLE_NUMBER_MAX_LENGTH.
 */
export function nextTableNumber(last: string | null, taken: Iterable<string>): string | null {
  const used = new Set(taken);
  if (last === null) {
    for (let n = 1n; n <= BigInt(used.size + 1); n += 1n) {
      if (!used.has(n.toString())) return n.toString();
    }
    return null;
  }
  const parsed = parse(last);
  const prefix = parsed.value === null ? `${last} ` : parsed.prefix;
  let value = parsed.value === null ? 2n : parsed.value + 1n;
  // At most every taken number is skipped once.
  for (let tries = 0; tries <= used.size; tries += 1) {
    const candidate = format(prefix, value, parsed.width);
    if (Array.from(candidate).length > TABLE_NUMBER_MAX_LENGTH) return null;
    if (!used.has(candidate)) return candidate;
    value += 1n;
  }
  return null;
}

export type TableRangeProblem = 'format' | 'order' | 'too_many' | 'too_long';

/**
 * Every number from `from` to `to`, both included, in `from`'s format:
 * "1"–"10", "01"–"12", "A1"–"A5". Both need the same text before their digits.
 */
export function tableNumberRange(
  from: string,
  to: string,
):
  | { readonly ok: true; readonly numbers: readonly string[] }
  | { readonly ok: false; readonly problem: TableRangeProblem } {
  const start = parse(from);
  const end = parse(to);
  if (start.value === null || end.value === null || start.prefix !== end.prefix) {
    return { ok: false, problem: 'format' };
  }
  if (end.value < start.value) return { ok: false, problem: 'order' };
  if (end.value - start.value + 1n > BigInt(MAX_TABLES_PER_BATCH)) {
    return { ok: false, problem: 'too_many' };
  }
  const numbers: string[] = [];
  for (let value = start.value; value <= end.value; value += 1n) {
    const number = format(start.prefix, value, start.width);
    if (Array.from(number).length > TABLE_NUMBER_MAX_LENGTH)
      return { ok: false, problem: 'too_long' };
    numbers.push(number);
  }
  return { ok: true, numbers };
}

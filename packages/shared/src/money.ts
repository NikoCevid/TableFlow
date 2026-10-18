import { SUPPORTED_CURRENCIES, type Currency } from '@tableflow/types';

/**
 * Money. The ONLY place in the codebase where monetary arithmetic happens.
 *
 * Rules:
 *  - amounts are integers in minor units (cents); never floats, never Decimal;
 *  - the gross price is the source of truth;
 *  - every operation validates its result, so an overflow can never be stored.
 */

/** Largest absolute amount (minor units) the system represents. Fits a Postgres INTEGER. */
export const MONEY_MAX_MINOR_UNITS = 2_000_000_000;

/** Largest single catalogue price (minor units). Mirrors the `price_gross` CHECK in the database. */
export const PRICE_MAX_MINOR_UNITS = 100_000_000;

/** Minor-unit exponent per supported currency (ISO 4217). */
const CURRENCY_EXPONENT: Readonly<Record<Currency, number>> = { EUR: 2 };

export type MoneyErrorCode =
  | 'NOT_AN_INTEGER'
  | 'OUT_OF_RANGE'
  | 'UNSUPPORTED_CURRENCY'
  | 'CURRENCY_MISMATCH'
  | 'INVALID_FORMAT'
  | 'INVALID_QUANTITY'
  | 'INVALID_RATE'
  | 'NEGATIVE_AMOUNT';

export class MoneyError extends Error {
  readonly code: MoneyErrorCode;

  constructor(code: MoneyErrorCode, message: string) {
    super(message);
    this.name = 'MoneyError';
    this.code = code;
  }
}

export interface Money {
  /** Integer amount in minor units (cents). */
  readonly amount: number;
  readonly currency: Currency;
}

export function isSupportedCurrency(value: unknown): value is Currency {
  return typeof value === 'string' && (SUPPORTED_CURRENCIES as readonly string[]).includes(value);
}

function assertCurrency(currency: string): asserts currency is Currency {
  if (!isSupportedCurrency(currency)) {
    throw new MoneyError('UNSUPPORTED_CURRENCY', 'Unsupported currency');
  }
}

function assertAmount(amount: number): void {
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount)) {
    throw new MoneyError('NOT_AN_INTEGER', 'Money amount must be an integer number of minor units');
  }
  if (Math.abs(amount) > MONEY_MAX_MINOR_UNITS) {
    throw new MoneyError('OUT_OF_RANGE', 'Money amount is out of the supported range');
  }
}

/** Creates a validated Money value. `amount` is in minor units. */
export function money(amount: number, currency: string): Money {
  assertAmount(amount);
  assertCurrency(currency);
  // Normalise -0 so equality and serialisation behave.
  return Object.freeze({ amount: amount === 0 ? 0 : amount, currency });
}

export function zero(currency: string): Money {
  return money(0, currency);
}

/**
 * Compared as plain strings on purpose: with a single supported currency the
 * type system considers the check redundant, but values may originate from
 * untrusted or persisted data and must be verified at runtime.
 */
function sameCurrency(a: Money, b: Money): boolean {
  const left: string = a.currency;
  const right: string = b.currency;
  return left === right;
}

function assertSameCurrency(a: Money, b: Money): void {
  if (!sameCurrency(a, b)) {
    throw new MoneyError('CURRENCY_MISMATCH', 'Cannot combine amounts in different currencies');
  }
}

export function add(a: Money, b: Money): Money {
  assertSameCurrency(a, b);
  return money(a.amount + b.amount, a.currency);
}

export function subtract(a: Money, b: Money): Money {
  assertSameCurrency(a, b);
  return money(a.amount - b.amount, a.currency);
}

/** Multiplies by a non-negative integer quantity. There is no fractional multiplication. */
export function multiply(a: Money, quantity: number): Money {
  if (!Number.isSafeInteger(quantity) || quantity < 0) {
    throw new MoneyError('INVALID_QUANTITY', 'Quantity must be a non-negative integer');
  }
  const result = a.amount * quantity;
  if (!Number.isSafeInteger(result)) {
    throw new MoneyError('OUT_OF_RANGE', 'Money amount is out of the supported range');
  }
  return money(result, a.currency);
}

/** Sums a list. The currency is explicit so that an empty list has a defined result. */
export function sum(items: readonly Money[], currency: string): Money {
  let total = zero(currency);
  for (const item of items) {
    total = add(total, item);
  }
  return total;
}

export function equals(a: Money, b: Money): boolean {
  return sameCurrency(a, b) && a.amount === b.amount;
}

const DECIMAL_INPUT = /^(\d{1,9})(?:[.,](\d{1,2}))?$/;

/**
 * Parses human input ("3,50", "3.5", "12") into minor units WITHOUT floating
 * point: "1.15" is exactly 115, where `1.15 * 100` in IEEE 754 is 114.99999999999999.
 * Accepts a comma or a dot as the decimal separator, at most two decimals, no
 * sign, no thousands separators and no currency symbol.
 */
export function parseToMinorUnits(input: string): number {
  if (typeof input !== 'string') {
    throw new MoneyError('INVALID_FORMAT', 'Amount must be a string');
  }
  const match = DECIMAL_INPUT.exec(input.trim());
  if (!match) {
    throw new MoneyError('INVALID_FORMAT', 'Amount is not a valid decimal number');
  }
  const whole = Number.parseInt(match[1] ?? '0', 10);
  const fraction = Number.parseInt((match[2] ?? '').padEnd(2, '0'), 10);
  const amount = whole * 100 + fraction;
  assertAmount(amount);
  return amount;
}

/**
 * Formats for DISPLAY only. The result must never be parsed back or used in
 * arithmetic. Built from integer parts, so no float is involved.
 */
export function formatMoney(value: Money, locale = 'hr-HR'): string {
  const exponent = CURRENCY_EXPONENT[value.currency];
  const divisor = 10 ** exponent;
  const absolute = Math.abs(value.amount);
  const whole = Math.trunc(absolute / divisor);
  const fraction = String(absolute % divisor).padStart(exponent, '0');

  // -0 keeps the minus sign for amounts between -0.99 and -0.01.
  const signedWhole = value.amount < 0 ? -whole : whole;
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: value.currency,
    minimumFractionDigits: exponent,
    maximumFractionDigits: exponent,
  })
    .formatToParts(signedWhole)
    .map((part) => (part.type === 'fraction' ? fraction : part.value))
    .join('');
}

export interface TaxBreakdown {
  readonly gross: Money;
  readonly net: Money;
  readonly tax: Money;
}

/**
 * Extracts the tax contained in a gross amount: tax = gross * rate / (1 + rate),
 * rounded half-up to the minor unit using integer arithmetic only.
 * `rateBps` is the rate in basis points (2500 = 25 %).
 *
 * NOT USED IN LITE. Prepared for the full MVP (receipts).
 *
 * EXTERNAL VALIDATION REQUIRED: the official rounding rule and the per-rate
 * calculation for a Croatian fiscal receipt must be confirmed with an accountant
 * and the current fiscalisation specification before this is used for receipts.
 */
export function taxFromGross(gross: Money, rateBps: number): TaxBreakdown {
  if (!Number.isSafeInteger(rateBps) || rateBps < 0 || rateBps > 10_000) {
    throw new MoneyError('INVALID_RATE', 'Tax rate must be an integer between 0 and 10000 bps');
  }
  if (gross.amount < 0) {
    throw new MoneyError('NEGATIVE_AMOUNT', 'Gross amount must not be negative');
  }
  const numerator = gross.amount * rateBps; // <= 2e9 * 1e4 = 2e13, well inside 2^53
  const denominator = 10_000 + rateBps;
  // Half-up: floor((2n + d) / 2d). All operands are non-negative safe integers.
  const taxAmount = Math.floor((2 * numerator + denominator) / (2 * denominator));
  const tax = money(taxAmount, gross.currency);
  return { gross, net: subtract(gross, tax), tax };
}

/**
 * The average of `count` amounts whose sum is `total` (minor units), rounded
 * half up to a whole minor unit; null when there is nothing to average.
 * Integer arithmetic only. For display (analytics): not a fiscal figure.
 */
export function averageMinorUnits(total: number, count: number): number | null {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new MoneyError('OUT_OF_RANGE', 'Count must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(total) || total < 0 || total > Number.MAX_SAFE_INTEGER / 4) {
    throw new MoneyError('OUT_OF_RANGE', 'Total must be a non-negative safe integer');
  }
  if (count === 0) return null;
  // Half-up: floor((2t + c) / 2c), exact for these operands.
  return Math.floor((2 * total + count) / (2 * count));
}

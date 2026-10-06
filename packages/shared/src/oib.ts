/**
 * OIB (osobni identifikacijski broj) validation: 11 digits, the last one being
 * an ISO 7064 MOD 11,10 check digit computed over the first ten.
 *
 * This validates the FORMAT and CHECKSUM only. It does not prove that the OIB
 * was issued or that it belongs to the venue.
 */
const OIB_FORMAT = /^[0-9]{11}$/;

/** Computes the ISO 7064 MOD 11,10 check digit for a string of exactly 10 digits. */
export function oibCheckDigit(firstTenDigits: string): number {
  if (!/^[0-9]{10}$/.test(firstTenDigits)) {
    throw new RangeError('Expected exactly 10 digits');
  }
  let remainder = 10;
  for (const char of firstTenDigits) {
    remainder = (remainder + (char.charCodeAt(0) - 48)) % 10;
    if (remainder === 0) remainder = 10;
    remainder = (remainder * 2) % 11;
  }
  const check = 11 - remainder;
  return check === 10 ? 0 : check;
}

export function isValidOib(value: unknown): value is string {
  if (typeof value !== 'string' || !OIB_FORMAT.test(value)) return false;
  return oibCheckDigit(value.slice(0, 10)) === value.charCodeAt(10) - 48;
}

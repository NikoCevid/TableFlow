/** The print shop's QR codes (A-221): what the API and the platform's page both need. */

/**
 * Tables of one ZIP. Far above a real café, and what bounds the size of the
 * answer and the time it takes: the pictures themselves have a fixed size.
 */
export const MAX_TABLES_PER_QR_EXPORT = 200;

/**
 * Header of the ZIP: the tables left out, by reason, as URI-encoded JSON
 * (`{"no_image":["4"]}`). Table numbers only.
 */
export const QR_EXPORT_OMITTED_HEADER = 'x-qr-export-omitted';

/**
 * Why a table is not in the ZIP:
 *  - no_code:     it has no ACTIVE code;
 *  - no_image:    the picture of its code is missing or cannot be read;
 *  - old_address: its code leads to another address than today's.
 */
export const QR_EXPORT_OMISSIONS = ['no_code', 'no_image', 'old_address'] as const;
export type QrExportOmission = (typeof QR_EXPORT_OMISSIONS)[number];

/** Names that never exist on the public internet (RFC 2606, 6761, 6762, 8375 and home routers). */
const PRIVATE_SUFFIX = /\.(localhost|local|lan|home|internal|arpa|test|example|invalid)$/;

/**
 * Whether codes made here lead to a test: anything but the production
 * installation on a public https name. Printing them would cost money and
 * give a café codes that do not work.
 */
export function isTestAddress(webOrigin: string, appEnv: string): boolean {
  if (appEnv !== 'production') return true;
  if (!URL.canParse(webOrigin)) return true;
  const { protocol, hostname } = new URL(webOrigin);
  return (
    protocol !== 'https:' ||
    !hostname.includes('.') ||
    hostname.startsWith('[') ||
    /^[\d.]+$/.test(hostname) ||
    PRIVATE_SUFFIX.test(hostname)
  );
}

/** "Kafić Šalica & co." -> "kafic-salica-co": safe in a file name on every system. */
export function fileNamePart(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Name of the ZIP itself. */
export function qrExportFileName(venueName: string): string {
  return `${fileNamePart(venueName) || 'kafic'}-qr-kodovi.zip`;
}

/**
 * `<venue>-stol-<number>` for each number, in order. Digits are padded to the
 * longest of the list (at least two), so that the files sort as the tables do.
 * Numbers that differ only in signs a file name cannot carry get "-2", "-3".
 */
export function qrFileNames(venueName: string, numbers: readonly string[]): string[] {
  const longest = Math.max(
    2,
    ...numbers.flatMap((number) => (number.match(/\d+/g) ?? []).map((digits) => digits.length)),
  );
  const venue = fileNamePart(venueName) || 'kafic';
  const taken = new Set<string>();
  return numbers.map((number) => {
    const label =
      fileNamePart(number).replace(/\d+/g, (digits) => digits.padStart(longest, '0')) || 'x';
    let name = `${venue}-stol-${label}`;
    for (let copy = 2; taken.has(name); copy += 1) name = `${venue}-stol-${label}-${String(copy)}`;
    taken.add(name);
    return name;
  });
}

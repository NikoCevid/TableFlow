import { type QrExportOmission, qrFileNames } from '@tableflow/shared';
import { strToU8, zipSync } from 'fflate';
import { type QrMatrix, renderPrintPng, renderQrSvg } from './qr-matrix.ts';
import { renderSticker } from './sticker.ts';

export const TEST_ADDRESS_WARNING = 'Ovi kodovi vode na testnu adresu i neće raditi u kafiću.';

/** One table of the export: its code, or why it is left out. */
export interface ExportTable {
  readonly number: string;
  readonly name: string | null;
  readonly code: QrMatrix | QrExportOmission;
}

const OMITTED: Readonly<Record<QrExportOmission, string>> = {
  no_code: 'izostavljen: stol nema aktivan QR kod',
  no_image: 'izostavljen: slika QR koda ne može se učitati',
  old_address: 'izostavljen: QR kod vodi na staru adresu',
};

/**
 * A cell for a spreadsheet: quoted, and a text that a spreadsheet would run as
 * a formula starts with an apostrophe (a table's name is typed by people).
 */
function cell(value: string): string {
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[";\r\n']/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** For people in Croatia: semicolons and a byte order mark, as their Excel reads it. */
function csv(rows: readonly (readonly string[])[]): string {
  const byteOrderMark = String.fromCharCode(0xfeff);
  return byteOrderMark + rows.map((row) => `${row.map(cell).join(';')}\r\n`).join('');
}

function instructions(venueName: string, address: string, testAddress: boolean): string {
  return [
    `UPUTE ZA TISKARU: QR kodovi za stolove, ${venueName}`,
    '',
    ...(testAddress ? [`UPOZORENJE: ${TEST_ADDRESS_WARNING}`, 'Ne tiskajte ih.', ''] : []),
    'Što je u mapi',
    '- Za svaki stol QR kod u dva oblika: SVG (vektor, za tisak) i PNG (najmanje 2000 x 2000 px).',
    '- naljepnice/ : gotova naljepnica za svaki stol (SVG, 70 x 92 mm). Slova su pretvorena u krivulje.',
    '- popis-stolova.csv : koja datoteka pripada kojem stolu. PNG i naljepnica zovu se jednako kao SVG.',
    '',
    'Veličina',
    '- QR kod najmanje 3 x 3 cm, preporuka 4-5 cm.',
    '- U bijeli rub oko koda ne tiskati ništa. Rub je dio datoteke i ne smije se odrezati.',
    '- Kod ostaje crn na bijeloj podlozi, bez logotipa i bez promjene omjera.',
    '',
    'Materijal',
    '- Vinil otporan na vodu i brisanje, bijela podloga.',
    '- Mat laminacija, ne sjajna: na sjajnoj se svjetlo odbija i kod se ne očita.',
    '',
    'Prije cijele naklade',
    '- Napraviti probni otisak i skenirati ga mobitelom.',
    `- Otvara se adresa koja počinje s ${address}`,
    '- Svaki stol ima svoj kod: broj na naljepnici mora odgovarati stolu.',
    '',
  ].join('\r\n');
}

/**
 * The print shop's ZIP. Tables come in the order given. Nothing in it, no name
 * and no text, carries a token: only the codes themselves do.
 */
export async function buildQrExport(input: {
  readonly venueName: string;
  readonly address: string;
  readonly testAddress: boolean;
  readonly tables: readonly ExportTable[];
}): Promise<Buffer> {
  const names = qrFileNames(
    input.venueName,
    input.tables.map(({ number }) => number),
  );
  const files: Record<string, Uint8Array> = {};
  const rows: string[][] = [['broj stola', 'naziv stola', 'naziv datoteke', 'napomena']];
  for (const [index, table] of input.tables.entries()) {
    const name = names[index] ?? '';
    if (typeof table.code === 'string') {
      rows.push([table.number, table.name ?? '', '', OMITTED[table.code]]);
      continue;
    }
    files[`${name}.svg`] = strToU8(renderQrSvg(table.code));
    files[`${name}.png`] = await renderPrintPng(table.code);
    const sticker = renderSticker(table.code, table.number);
    if (sticker !== undefined) files[`naljepnice/${name}.svg`] = strToU8(sticker);
    rows.push([
      table.number,
      table.name ?? '',
      `${name}.svg`,
      sticker === undefined
        ? 'bez gotove naljepnice: broj stola ima znak koji se ne može ispisati'
        : '',
    ]);
  }
  files['popis-stolova.csv'] = strToU8(csv(rows));
  files['UPUTE-ZA-TISKARU.txt'] = strToU8(
    String.fromCharCode(0xfeff) + instructions(input.venueName, input.address, input.testAddress),
  );
  return Buffer.from(zipSync(files, { level: 6 }));
}

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { strFromU8, unzipSync } from 'fflate';
import jsQR from 'jsqr';
import QRCode from 'qrcode';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { renderQrPng } from '../../src/modules/tables/qr-image.ts';
import { TEST_ADDRESS_WARNING, buildQrExport } from '../../src/modules/tables/qr-export.ts';
import {
  QUIET_ZONE,
  type QrMatrix,
  readQrMatrix,
  readQrText,
  renderPrintPng,
  renderQrSvg,
} from '../../src/modules/tables/qr-matrix.ts';
import { STICKER_COLORS, renderSticker } from '../../src/modules/tables/sticker.ts';

const URL_OF = (token: string) => `https://app.tableflow.example/t/${token}`;
const TOKEN = `${'aB3_-'.repeat(8)}xyz`;

async function matrixOf(url: string): Promise<QrMatrix> {
  const matrix = await readQrMatrix(await renderQrPng(url));
  if (matrix === undefined) throw new Error('no matrix');
  return matrix;
}

/** Reads a picture as a phone would. */
async function decode(image: Buffer): Promise<string | undefined> {
  const { data, info } = await sharp(image, { density: 300 })
    .flatten({ background: '#ffffff' })
    .resize({ width: 800 })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return jsQR(new Uint8ClampedArray(data), info.width, info.height)?.data;
}

describe('readQrMatrix', () => {
  it.each([
    'http://localhost:3000/t/',
    'https://app.tableflow.example/t/',
    `https://${'dugacka-domena-'.repeat(6)}kafic.example/t/`,
  ])('gives back every module of the code that was printed (%s)', async (prefix) => {
    const url = `${prefix}${TOKEN}`;
    const original = QRCode.create(url, { errorCorrectionLevel: 'Q' }).modules;
    const matrix = await matrixOf(url);
    expect(matrix.size).toBe(original.size);
    expect([...matrix.modules]).toEqual([...original.data].map((module) => (module ? 1 : 0)));
    expect(readQrText(matrix)).toBe(url);
  });

  it('refuses what is not a picture of a code', async () => {
    const plain = (background: string, height = 100) =>
      sharp({ create: { width: 100, height, channels: 3, background } })
        .png()
        .toBuffer();
    expect(await readQrMatrix(Buffer.from('not a picture'))).toBeUndefined();
    expect(await readQrMatrix(await plain('#ffffff'))).toBeUndefined();
    expect(await readQrMatrix(await plain('#000000'))).toBeUndefined();
    expect(await readQrMatrix(await plain('#000000', 60))).toBeUndefined();
  });
});

describe('what the print shop gets', () => {
  it('a black and white vector with a quiet zone of 4 modules', async () => {
    const matrix = await matrixOf(URL_OF(TOKEN));
    const svg = renderQrSvg(matrix);
    const side = matrix.size + 2 * QUIET_ZONE;
    expect(QUIET_ZONE).toBe(4);
    expect(svg).toContain(`viewBox="0 0 ${String(side)} ${String(side)}"`);
    expect(new Set(svg.match(/#[0-9a-f]{6}/g))).toEqual(new Set(['#ffffff', '#000000']));
    expect(svg).not.toMatch(/<text|<image|font/);
    expect(await decode(Buffer.from(svg))).toBe(URL_OF(TOKEN));
  });

  it('a PNG of at least 2000 x 2000 px with a white edge', async () => {
    const png = await renderPrintPng(await matrixOf(URL_OF(TOKEN)));
    const { data, info } = await sharp(png)
      .toColourspace('b-w')
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(info.width).toBe(info.height);
    expect(info.width).toBeGreaterThanOrEqual(2000);
    expect(new Set(data)).toEqual(new Set([0, 255]));
    expect(await decode(png)).toBe(URL_OF(TOKEN));
    expect(png.length).toBeLessThan(100_000);
  });

  it('a sticker that needs no font, in the colours of the design system', async () => {
    const matrix = await matrixOf(URL_OF(TOKEN));
    const sticker = renderSticker(matrix, '7') ?? '';
    expect(sticker).not.toMatch(/<text|<image|font/);
    expect(await decode(Buffer.from(sticker))).toBe(URL_OF(TOKEN));
    const tokens = readFileSync(
      fileURLToPath(new URL('../../../../packages/ui/src/tokens.css', import.meta.url)),
      'utf8',
    );
    expect(tokens).toContain(`--tf-accent: ${STICKER_COLORS.accent};`);
    expect(tokens).toContain(`--tf-text: ${STICKER_COLORS.text};`);
    // The longest number a table may have, with our letters; and a sign no outline exists for.
    expect(renderSticker(matrix, 'Šank čćžđ 12345')).toBeDefined();
    expect(renderSticker(matrix, 'Бар 1')).toBeUndefined();
  });

  const build = async (testAddress: boolean) =>
    unzipSync(
      await buildQrExport({
        venueName: 'Kafić Demo',
        address: 'https://app.tableflow.example',
        testAddress,
        tables: [
          { number: '7', name: 'Uz prozor; lijevo', code: await matrixOf(URL_OF(TOKEN)) },
          { number: '8', name: '=1+1', code: 'no_code' },
          { number: 'Бар', name: null, code: await matrixOf(URL_OF(TOKEN)) },
        ],
      }),
    );

  it('names, a list and instructions', async () => {
    const files = await build(false);
    expect(Object.keys(files).sort()).toEqual([
      'UPUTE-ZA-TISKARU.txt',
      'kafic-demo-stol-07.png',
      'kafic-demo-stol-07.svg',
      'kafic-demo-stol-x.png',
      'kafic-demo-stol-x.svg',
      'naljepnice/kafic-demo-stol-07.svg',
      'popis-stolova.csv',
    ]);
    expect(strFromU8(files['popis-stolova.csv'] ?? new Uint8Array()).split('\r\n')).toEqual([
      'broj stola;naziv stola;naziv datoteke;napomena',
      '7;"Uz prozor; lijevo";kafic-demo-stol-07.svg;',
      `8;"'=1+1";;izostavljen: stol nema aktivan QR kod`,
      'Бар;;kafic-demo-stol-x.svg;bez gotove naljepnice: broj stola ima znak koji se ne može ispisati',
      '',
    ]);
    // The byte order mark that makes Excel read č and š (strFromU8 hides it).
    expect([...(files['popis-stolova.csv'] ?? []).slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = strFromU8(files['UPUTE-ZA-TISKARU.txt'] ?? new Uint8Array());
    for (const words of [
      '3 x 3 cm',
      '4-5 cm',
      'bijeli rub',
      'Mat laminacija, ne sjajna',
      'Vinil otporan na vodu i brisanje',
      'probni otisak',
    ]) {
      expect(text).toContain(words);
    }
  });

  it('the instructions warn of a test address, and only then', async () => {
    const text = (files: Record<string, Uint8Array>) =>
      strFromU8(files['UPUTE-ZA-TISKARU.txt'] ?? new Uint8Array());
    expect(TEST_ADDRESS_WARNING).toBe('Ovi kodovi vode na testnu adresu i neće raditi u kafiću.');
    expect(text(await build(true))).toContain(TEST_ADDRESS_WARNING);
    expect(text(await build(false))).not.toContain('testnu adresu');
  });
});

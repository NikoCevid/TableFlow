import { type QrMatrix, QUIET_ZONE, qrPath } from './qr-matrix.ts';
import { DISPLAY_GLYPHS, type Outline, SCAN_LINE, UNITS_PER_EM } from './sticker-glyphs.ts';

/** The design system's colours (packages/ui/src/tokens.css; a test compares them). */
export const STICKER_COLORS = {
  accent: '#315c45',
  text: '#2b2722',
} as const;

/** In millimetres. */
const WIDTH = 70;
const HEIGHT = 92;
const QR_SIDE = 56;
/** What a line of text may take at most. */
const LINE = 58;
const NUMBER_SIZE = 13;

function layOut(text: string): Outline[] | undefined {
  const glyphs: Outline[] = [];
  for (const character of text.normalize('NFC')) {
    const glyph = Object.hasOwn(DISPLAY_GLYPHS, character) ? DISPLAY_GLYPHS[character] : undefined;
    if (glyph === undefined) return undefined;
    glyphs.push(glyph);
  }
  return glyphs;
}

const round = (value: number) => String(Math.round(value * 10_000) / 10_000);

/** Outlines in a row, centred, at most `size` mm high and never wider than `LINE`. */
function centred(glyphs: readonly Outline[], size: number, baseline: number, fill: string): string {
  const advance = glyphs.reduce((sum, glyph) => sum + glyph.advance, 0);
  const scale = Math.min(size / UNITS_PER_EM, LINE / advance);
  let x = 0;
  const paths = glyphs.map((glyph) => {
    const path =
      glyph.path === '' ? '' : `<path transform="translate(${String(x)} 0)" d="${glyph.path}"/>`;
    x += glyph.advance;
    return path;
  });
  return `<g transform="translate(${round((WIDTH - advance * scale) / 2)} ${round(baseline)}) scale(${round(scale)})" fill="${fill}">${paths.join('')}</g>`;
}

/**
 * The finished sticker of a table: "Stol 7", its code, and what to do with it in
 * two languages. Letters are outlines, so the print shop needs no font; nothing
 * is coloured up to the edge, so it needs no bleed. The code alone stands on
 * white of its own. Undefined when the table's number has a sign the outlines
 * do not cover.
 */
export function renderSticker(matrix: QrMatrix, number: string): string | undefined {
  const title = layOut(`Stol ${number}`);
  if (title === undefined) return undefined;
  const qr = String(matrix.size + 2 * QUIET_ZONE);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${String(WIDTH)}mm" height="${String(HEIGHT)}mm" viewBox="0 0 ${String(WIDTH)} ${String(HEIGHT)}">` +
    `<rect x="2.5" y="2.5" width="${String(WIDTH - 5)}" height="${String(HEIGHT - 5)}" rx="5" fill="none" stroke="${STICKER_COLORS.accent}" stroke-width="0.5"/>` +
    centred(title, NUMBER_SIZE, 17.5, STICKER_COLORS.accent) +
    `<svg x="${String((WIDTH - QR_SIDE) / 2)}" y="21.5" width="${String(QR_SIDE)}" height="${String(QR_SIDE)}" viewBox="0 0 ${qr} ${qr}" shape-rendering="crispEdges">` +
    `<rect width="${qr}" height="${qr}" fill="#ffffff"/><path d="${qrPath(matrix)}" fill="#000000"/></svg>` +
    centred([SCAN_LINE], 4, 83.5, STICKER_COLORS.text) +
    `</svg>\n`
  );
}

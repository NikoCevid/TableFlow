import { promisify } from 'node:util';
import { crc32, deflate } from 'node:zlib';
import jsQR from 'jsqr';
import sharp from 'sharp';

const deflateAsync = promisify(deflate);

/**
 * The modules of a QR code, read back from the picture stored when the code
 * was made (A-221). The token is not stored anywhere, so a vector for the print
 * shop cannot be drawn from it; but the stored PNG is a lossless drawing of
 * square modules, so reading one point in the middle of each gives back
 * exactly the code that is on the table's stand, in any size or format.
 */
export interface QrMatrix {
  /** Modules along one side, without the quiet zone. */
  readonly size: number;
  /** Row by row; 1 is a dark module. */
  readonly modules: Uint8Array;
}

/** Light modules around the code: the specification's minimum. */
export const QUIET_ZONE = 4;

/** A finder pattern (the square in a corner) is this many modules wide. */
const FINDER = 7;

/** The matrix of a picture made by `renderQrPng`, or undefined if it is not one. */
export async function readQrMatrix(png: Buffer): Promise<QrMatrix | undefined> {
  let image: { data: Buffer; info: { width: number; height: number } };
  try {
    image = await sharp(png, { limitInputPixels: 4096 * 4096 })
      .flatten({ background: '#ffffff' })
      .toColourspace('b-w')
      .extractChannel(0)
      .raw()
      .toBuffer({ resolveWithObject: true });
  } catch {
    return undefined;
  }
  const { data } = image;
  const { width, height } = image.info;
  const dark = (x: number, y: number) => (data[y * width + x] ?? 255) < 128;

  // The first dark point is the corner of the top-left finder pattern.
  const first = data.findIndex((value) => value < 128);
  if (first === -1 || width !== height) return undefined;
  const top = Math.floor(first / width);
  const left = first % width;
  let finder = 0;
  while (dark(left + finder, top)) finder += 1;
  let right = width - 1;
  while (right > left && !dark(right, top)) right -= 1;
  const side = right - left + 1;
  const size = Math.round((side * FINDER) / finder);
  // Sizes of QR versions 1 to 40.
  if (size < 21 || size > 177 || (size - 17) % 4 !== 0) return undefined;

  const step = side / size;
  if (top + side > height) return undefined;
  const modules = new Uint8Array(size * size);
  for (let row = 0; row < size; row += 1) {
    for (let column = 0; column < size; column += 1) {
      const x = Math.floor(left + (column + 0.5) * step);
      const y = Math.floor(top + (row + 0.5) * step);
      modules[row * size + column] = dark(x, y) ? 1 : 0;
    }
  }
  return { size, modules };
}

/** Grey pixels of the code with its quiet zone, `scale` pixels per module. */
function pixels({ size, modules }: QrMatrix, scale: number): { side: number; data: Buffer } {
  const side = (size + 2 * QUIET_ZONE) * scale;
  const data = Buffer.alloc(side * side, 255);
  for (let row = 0; row < size; row += 1) {
    const line = (row + QUIET_ZONE) * scale * side;
    for (let column = 0; column < size; column += 1) {
      if (modules[row * size + column] !== 1) continue;
      const start = line + (column + QUIET_ZONE) * scale;
      data.fill(0, start, start + scale);
    }
    for (let copy = 1; copy < scale; copy += 1) {
      data.copy(data, line + copy * side, line, line + side);
    }
  }
  return { side, data };
}

/**
 * What the code says, read as a phone would. CONTAINS THE TOKEN: compare it and
 * forget it, never log or store it.
 */
export function readQrText(matrix: QrMatrix): string | undefined {
  const { side, data } = pixels(matrix, 4);
  const rgba = new Uint8ClampedArray(side * side * 4);
  for (let index = 0; index < data.length; index += 1) {
    rgba.fill(data[index] ?? 255, index * 4, index * 4 + 3);
    rgba[index * 4 + 3] = 255;
  }
  return jsQR(rgba, side, side, { inversionAttempts: 'dontInvert' })?.data;
}

/** The dark modules as one SVG path, one unit per module, the quiet zone included in the offset. */
export function qrPath({ size, modules }: QrMatrix): string {
  let path = '';
  for (let row = 0; row < size; row += 1) {
    for (let column = 0; column < size; column += 1) {
      if (modules[row * size + column] !== 1) continue;
      let length = 1;
      while (column + length < size && modules[row * size + column + length] === 1) length += 1;
      path += `M${String(column + QUIET_ZONE)} ${String(row + QUIET_ZONE)}h${String(length)}v1h-${String(length)}z`;
      column += length;
    }
  }
  return path;
}

/** A vector of the code, black on white, 5 cm wide with its quiet zone until somebody resizes it. */
export function renderQrSvg(matrix: QrMatrix): string {
  const side = String(matrix.size + 2 * QUIET_ZONE);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="50mm" height="50mm" viewBox="0 0 ${side} ${side}" shape-rendering="crispEdges">` +
    `<rect width="${side}" height="${side}" fill="#ffffff"/>` +
    `<path d="${qrPath(matrix)}" fill="#000000"/></svg>\n`
  );
}

/** The print shop's PNG is at least this wide and high. */
export const PRINT_PNG_PIXELS = 2000;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type: string, content: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), content]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(content.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
}

/**
 * A PNG with a whole number of pixels per module, so every edge is sharp: one
 * bit per pixel, black or white and nothing between. Written out here because
 * an image library spends a third of a second per code on finding the two
 * colours we already know, and a café has many tables.
 */
export async function renderPrintPng({ size, modules }: QrMatrix): Promise<Buffer> {
  const scale = Math.ceil(PRINT_PNG_PIXELS / (size + 2 * QUIET_ZONE));
  const side = (size + 2 * QUIET_ZONE) * scale;
  // Each line starts with its filter: 0 (none), or 2 (the same as the line above when all zeros).
  const stride = 1 + Math.ceil(side / 8);
  const lines = Buffer.alloc(stride * side);
  const white = Buffer.alloc(stride, 255);
  white[0] = 0;
  white.copy(lines, 0);
  for (let y = 1; y < side; y += 1) {
    const start = y * stride;
    const row = y / scale - QUIET_ZONE;
    if (!Number.isInteger(row) || row < 0 || row > size) {
      lines[start] = 2;
      continue;
    }
    white.copy(lines, start);
    for (let x = 0; row < size && x < size * scale; x += 1) {
      if (modules[row * size + Math.floor(x / scale)] !== 1) continue;
      const pixel = x + QUIET_ZONE * scale;
      const at = start + 1 + (pixel >> 3);
      lines[at] = (lines[at] ?? 255) & ~(0x80 >> (pixel & 7));
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  // One bit per pixel, greyscale; compression, filter and interlace have one value each.
  header[8] = 1;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', header),
    pngChunk('IDAT', await deflateAsync(lines)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

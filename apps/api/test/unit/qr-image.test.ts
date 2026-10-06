import { describe, expect, it } from 'vitest';
import { QR_IMAGE_CONTENT_TYPE, renderQrPng } from '../../src/modules/tables/qr-image.ts';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const URL = `https://app.tableflow.example/t/${'aB3_-'.repeat(8)}xyz`;

describe('renderQrPng', () => {
  it('produces a square PNG large enough to print', async () => {
    const png = await renderQrPng(URL);
    expect(QR_IMAGE_CONTENT_TYPE).toBe('image/png');
    expect(png.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    // IHDR: width and height are big-endian 32-bit integers at offsets 16 and 20.
    expect(png.subarray(12, 16).toString('ascii')).toBe('IHDR');
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    expect(width).toBe(height);
    // The library rounds the requested 1024 px down to a whole number of pixels per module.
    expect(width).toBeGreaterThanOrEqual(1000);
    expect(width).toBeLessThanOrEqual(1024);
    expect(png.length).toBeLessThan(200_000);
  });

  it('is deterministic for one URL and different for another', async () => {
    const [first, again, other] = await Promise.all([
      renderQrPng(URL),
      renderQrPng(URL),
      renderQrPng(URL.replace('xyz', 'xyZ')),
    ]);
    expect(first.equals(again)).toBe(true);
    expect(first.equals(other)).toBe(false);
  });
});

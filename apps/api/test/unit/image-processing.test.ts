import { crc32, deflateSync } from 'node:zlib';
import { IMAGE_UPLOAD, sniffImageType } from '@tableflow/shared';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import {
  ImageQueueFullError,
  ImageRejectedError,
  type ImageRejectionReason,
  ImageWorkQueue,
  processImage,
} from '../../src/modules/media/image-processing.ts';

function canvas(width: number, height: number, alpha = false) {
  return sharp({
    create: {
      width,
      height,
      channels: alpha ? 4 : 3,
      background: alpha ? { r: 200, g: 30, b: 30, alpha: 0.5 } : { r: 200, g: 30, b: 30 },
    },
  });
}

async function reasonOf(input: Buffer): Promise<ImageRejectionReason> {
  try {
    await processImage(input);
  } catch (error) {
    if (error instanceof ImageRejectedError) return error.reason;
    throw error;
  }
  throw new Error('the image was accepted');
}

/** A structurally valid PNG that CLAIMS the given size (with next to no pixel data behind it). */
function pngClaiming(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8 bit, RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc(1000))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('processImage: what is accepted', () => {
  it.each([
    ['jpeg', () => canvas(800, 600).jpeg().toBuffer()],
    ['png', () => canvas(800, 600).png().toBuffer()],
    ['webp', () => canvas(800, 600).webp().toBuffer()],
  ] as const)('re-encodes a %s as WebP of the same dimensions', async (_name, make) => {
    const result = await processImage(await make());
    expect(result.contentType).toBe('image/webp');
    expect(sniffImageType(result.body)).toBe('image/webp');
    expect([result.width, result.height]).toEqual([800, 600]);
    const metadata = await sharp(result.body).metadata();
    expect([metadata.format, metadata.width, metadata.height]).toEqual(['webp', 800, 600]);
  });

  it('scales a large image down to fit the maximum dimension, keeping its proportions', async () => {
    const result = await processImage(await canvas(4000, 2000).jpeg().toBuffer());
    expect([result.width, result.height]).toEqual([IMAGE_UPLOAD.maxOutputDimension, 800]);
    const portrait = await processImage(await canvas(1000, 3200).png().toBuffer());
    expect([portrait.width, portrait.height]).toEqual([500, IMAGE_UPLOAD.maxOutputDimension]);
  });

  it('never enlarges a small image', async () => {
    const result = await processImage(await canvas(40, 30).png().toBuffer());
    expect([result.width, result.height]).toEqual([40, 30]);
  });

  it('keeps transparency', async () => {
    const result = await processImage(await canvas(64, 64, true).png().toBuffer());
    expect((await sharp(result.body).metadata()).hasAlpha).toBe(true);
  });

  it('removes EXIF (camera, GPS), ICC and XMP: the output carries pixels only', async () => {
    const original = await canvas(320, 240)
      .withExif({
        IFD0: { Make: 'SecretCameraMaker', Artist: 'Private Person' },
        IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '45/1 48/1 54/1' },
      })
      .withIccProfile('p3')
      .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"><secret>xmp-payload</secret></x:xmpmeta>')
      .jpeg()
      .toBuffer();
    const before = await sharp(original).metadata();
    // The fixture really carries what the test claims is removed.
    expect(before.exif).toBeDefined();
    expect(before.icc).toBeDefined();
    expect(before.xmp).toBeDefined();
    expect(original.includes('SecretCameraMaker')).toBe(true);

    const result = await processImage(original);
    const after = await sharp(result.body).metadata();
    expect(after.exif).toBeUndefined();
    expect(after.icc).toBeUndefined();
    expect(after.xmp).toBeUndefined();
    expect(after.iptc).toBeUndefined();
    for (const secret of ['SecretCameraMaker', 'Private Person', 'xmp-payload', 'GPS']) {
      expect(result.body.includes(secret)).toBe(false);
    }
  });

  it('turns the image upright by its EXIF orientation before dropping the tag', async () => {
    // Stored 300x100 with "rotate 90 degrees to display": it is a 100x300 picture.
    const sideways = await canvas(300, 100).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    const result = await processImage(sideways);
    expect([result.width, result.height]).toEqual([100, 300]);
    expect((await sharp(result.body).metadata()).orientation).toBeUndefined();
  });

  it('drops anything appended to the file (polyglot)', async () => {
    const payload = '<script>alert(document.cookie)</script>';
    const polyglot = Buffer.concat([await canvas(50, 50).jpeg().toBuffer(), Buffer.from(payload)]);
    const result = await processImage(polyglot);
    expect(result.body.includes('script')).toBe(false);
  });

  it('keeps only the first frame of an animated WebP', async () => {
    // Three 20x20 frames of different shades, stacked.
    const frames = Buffer.concat([20, 120, 220].map((shade) => Buffer.alloc(20 * 20 * 3, shade)));
    const animated = await sharp(frames, {
      raw: { width: 20, height: 60, channels: 3, pageHeight: 20 },
    })
      .webp({ loop: 0, delay: [100, 100, 100] })
      .toBuffer();
    expect((await sharp(animated).metadata()).pages).toBe(3);
    const result = await processImage(animated);
    expect([result.width, result.height]).toEqual([20, 20]);
    expect((await sharp(result.body).metadata()).pages ?? 1).toBe(1);
  });
});

describe('processImage: what is refused', () => {
  it('an empty upload', async () => {
    expect(await reasonOf(Buffer.alloc(0))).toBe('empty');
  });

  it('an upload over the size limit, before anything looks at its content', async () => {
    const big = Buffer.alloc(IMAGE_UPLOAD.maxBytes + 1);
    big.set([0xff, 0xd8, 0xff]);
    expect(await reasonOf(big)).toBe('too_large');
  });

  it.each([
    ['SVG', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    [
      'SVG with an XML declaration',
      Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'),
    ],
    ['HTML', Buffer.from('<!doctype html><html><body>hi</body></html>')],
    ['plain text', Buffer.from('just some text that claims to be an image')],
    ['PDF', Buffer.from('%PDF-1.7\n1 0 obj\n')],
    ['TIFF', Buffer.from([0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0, 0, 0, 0, 0])],
    [
      'HEIF',
      Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic\0\0\0\0mif1heic')]),
    ],
  ] as const)('%s, without handing it to a decoder', async (_name, input) => {
    expect(await reasonOf(input)).toBe('unsupported_type');
  });

  it('formats the decoder library could read but we do not accept (GIF, real TIFF)', async () => {
    expect(await reasonOf(await canvas(10, 10).gif().toBuffer())).toBe('unsupported_type');
    expect(await reasonOf(await canvas(10, 10).tiff().toBuffer())).toBe('unsupported_type');
  });

  it('a file with an image signature and no image behind it', async () => {
    const fakeJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('<svg/>')]);
    expect(await reasonOf(fakeJpeg)).toBe('corrupt');
    const fakePng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
    ]);
    expect(await reasonOf(fakePng)).toBe('corrupt');
    expect(await reasonOf(Buffer.from('RIFF\0\0\0\0WEBPnot really'))).toBe('corrupt');
  });

  it('a truncated image', async () => {
    const whole = await canvas(600, 600).jpeg().toBuffer();
    expect(await reasonOf(whole.subarray(0, Math.floor(whole.length / 2)))).toBe('corrupt');
    const png = await sharp({
      create: {
        width: 400,
        height: 400,
        channels: 3,
        background: { r: 0, g: 0, b: 0 },
        noise: { type: 'gaussian', mean: 128, sigma: 30 },
      },
    })
      .png()
      .toBuffer();
    expect(await reasonOf(png.subarray(0, Math.floor(png.length / 2)))).toBe('corrupt');
  });

  it('a decompression bomb: a tiny file that claims an enormous image', async () => {
    const bomb = pngClaiming(50_000, 50_000);
    expect(bomb.length).toBeLessThan(200);
    expect(await reasonOf(bomb)).toBe('too_many_pixels');
  });

  it('a real image just over the pixel limit, and accepts one just under it', async () => {
    // 6400 x 6300 = 40.32 million pixels; 6300 x 6300 = 39.69 million.
    expect(await reasonOf(await canvas(6400, 6300).png({ compressionLevel: 1 }).toBuffer())).toBe(
      'too_many_pixels',
    );
    const result = await processImage(
      await canvas(6300, 6300).png({ compressionLevel: 1 }).toBuffer(),
    );
    expect([result.width, result.height]).toEqual([1600, 1600]);
  }, 60_000);

  it('the rejection never carries the decoder message', async () => {
    try {
      await processImage(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('x')]));
      expect.unreachable('must be rejected');
    } catch (error) {
      expect((error as Error).message).toBe('Image rejected: corrupt');
    }
  });
});

describe('the decoder library itself', () => {
  // Defence in depth behind the signature gate: importing the pipeline switches
  // off every loader except the three accepted formats, for the whole process.
  it('can no longer read other formats, whoever asks', async () => {
    const others: [string, Buffer][] = [
      ['gif', await canvas(10, 10).gif().toBuffer()],
      ['tiff', await canvas(10, 10).tiff().toBuffer()],
      ['svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>')],
    ];
    for (const [name, bytes] of others) {
      await expect(sharp(bytes).metadata(), name).rejects.toThrow();
    }
  });

  it('still reads the three accepted formats', async () => {
    for (const format of ['jpeg', 'png', 'webp'] as const) {
      const metadata = await sharp(await canvas(10, 10).toFormat(format).toBuffer()).metadata();
      expect(metadata.format).toBe(format);
    }
  });
});

describe('ImageWorkQueue', () => {
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };

  it('runs at most the allowed number at once, in arrival order', async () => {
    const queue = new ImageWorkQueue(2, 10);
    const gates = Array.from({ length: 6 }, deferred);
    const started: number[] = [];
    let running = 0;
    let peak = 0;
    const work = gates.map((gate, index) =>
      queue.run(async () => {
        started.push(index);
        running += 1;
        peak = Math.max(peak, running);
        await gate.promise;
        running -= 1;
        return index;
      }),
    );
    await Promise.resolve();
    expect(started).toEqual([0, 1]);
    expect(queue.stats).toEqual({ running: 2, waiting: 4 });
    // Finishing the second one lets exactly the next in line start.
    gates[1]?.resolve();
    await work[1];
    expect(started).toEqual([0, 1, 2]);
    for (const gate of gates) gate.resolve();
    expect(await Promise.all(work)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(queue.stats).toEqual({ running: 0, waiting: 0 });
    expect(started).toEqual([0, 1, 2, 3, 4, 5]);
    expect(peak).toBe(2);
  });

  it('refuses at once when the line is full, without starting the work', async () => {
    const queue = new ImageWorkQueue(1, 2);
    const gate = deferred();
    const first = queue.run(() => gate.promise);
    const waiting = [queue.run(() => Promise.resolve('a')), queue.run(() => Promise.resolve('b'))];
    let started = false;
    await expect(
      queue.run(() => {
        started = true;
        return Promise.resolve('never');
      }),
    ).rejects.toBeInstanceOf(ImageQueueFullError);
    expect(started).toBe(false);
    gate.resolve();
    await first;
    expect(await Promise.all(waiting)).toEqual(['a', 'b']);
    // Room again.
    expect(await queue.run(() => Promise.resolve('later'))).toBe('later');
  });

  it('work that fails gives its place back', async () => {
    const queue = new ImageWorkQueue(1, 5);
    const results = await Promise.allSettled([
      queue.run(() => Promise.reject(new Error('boom'))),
      queue.run(() => Promise.resolve('ok')),
      queue.run(() => {
        throw new Error('sync boom');
      }),
      queue.run(() => Promise.resolve('still ok')),
    ]);
    expect(results.map((result) => result.status)).toEqual([
      'rejected',
      'fulfilled',
      'rejected',
      'fulfilled',
    ]);
    expect(await queue.run(() => Promise.resolve('free'))).toBe('free');
  });

  it('real images queue up and all complete', async () => {
    const queue = new ImageWorkQueue(2, 20);
    const input = await canvas(1200, 900).jpeg().toBuffer();
    const results = await Promise.all(
      Array.from({ length: 12 }, () => queue.run(() => processImage(input))),
    );
    expect(results.every((result) => result.width === 1200)).toBe(true);
  });
});

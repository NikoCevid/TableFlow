import {
  IMAGE_UPLOAD,
  STORED_IMAGE_CONTENT_TYPE,
  type UploadableImageType,
  sniffImageType,
} from '@tableflow/shared';
import sharp, { type Metadata, type SharpOptions } from 'sharp';

/**
 * Why an upload was refused. A fixed vocabulary: the decoder's own messages
 * (which can quote parts of a hostile file) never leave this module.
 */
export type ImageRejectionReason =
  'empty' | 'too_large' | 'unsupported_type' | 'too_many_pixels' | 'corrupt';

export class ImageRejectedError extends Error {
  readonly reason: ImageRejectionReason;

  constructor(reason: ImageRejectionReason, cause?: unknown) {
    super(`Image rejected: ${reason}`, cause === undefined ? undefined : { cause });
    this.name = 'ImageRejectedError';
    this.reason = reason;
  }
}

export interface ProcessedImage {
  readonly body: Buffer;
  readonly contentType: typeof STORED_IMAGE_CONTENT_TYPE;
  readonly width: number;
  readonly height: number;
}

/** What libvips calls the three formats we accept. */
const DECODER_FORMAT: Readonly<Record<UploadableImageType, string>> = {
  'image/jpeg': 'jpeg',
  'image/png': 'png',
  'image/webp': 'webp',
};

/** One image may keep a decoder busy this long before it is given up on. */
const PROCESSING_TIMEOUT_SECONDS = 20;

const WEBP_QUALITY = 82;

/**
 * At most this many images are decoded at once in one process. A decoded image
 * is large (tens of megabytes); without a bound, a burst of uploads would be a
 * memory spike. The rest wait in line.
 */
const MAX_CONCURRENT_IMAGES = 2;

// Buffers in, buffers out: nothing here benefits from libvips' operation cache,
// and an uploaded file should not linger in it.
sharp.cache(false);

const DECODE_OPTIONS: SharpOptions = {
  // Decompression bomb guard: the decoder refuses before allocating.
  limitInputPixels: IMAGE_UPLOAD.maxInputPixels,
  // Truncated or damaged files are refused instead of being "repaired".
  failOn: 'error',
  // Only the first frame of an animated WebP is ever decoded.
  pages: 1,
  animated: false,
  sequentialRead: true,
};

let running = 0;
const waiting: (() => void)[] = [];

async function withSlot<T>(work: () => Promise<T>): Promise<T> {
  if (running >= MAX_CONCURRENT_IMAGES) {
    await new Promise<void>((resolve) => {
      waiting.push(resolve);
    });
  } else {
    running += 1;
  }
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    // The slot is handed over directly, so a new arrival cannot overtake the line.
    if (next === undefined) running -= 1;
    else next();
  }
}

function isPixelLimit(error: unknown): boolean {
  return error instanceof Error && /pixel limit/i.test(error.message);
}

/**
 * Turns an UNTRUSTED upload into the image that is stored and served.
 *
 * 1. Size, then signature: only JPEG, PNG and WebP, recognised by their first
 *    bytes. This gate comes BEFORE any decoder sees the file, because the
 *    decoder library can also read SVG, GIF, TIFF and HEIF and must never be
 *    asked to.
 * 2. The decoder must agree with the signature, and the pixel count must be
 *    within the limit.
 * 3. The image is decoded, turned upright (EXIF orientation), scaled down to
 *    fit the maximum dimension and encoded again as WebP.
 *
 * What is returned is a NEW file made from pixels only: EXIF (camera, GPS
 * position, time), ICC profiles, XMP, comments and anything appended to the
 * original are gone. The original bytes are never stored or served.
 */
export async function processImage(input: Buffer): Promise<ProcessedImage> {
  if (input.length === 0) throw new ImageRejectedError('empty');
  if (input.length > IMAGE_UPLOAD.maxBytes) throw new ImageRejectedError('too_large');
  const sniffed = sniffImageType(input);
  if (sniffed === undefined) throw new ImageRejectedError('unsupported_type');

  return withSlot(async () => {
    let metadata: Metadata;
    try {
      metadata = await sharp(input, DECODE_OPTIONS).metadata();
    } catch (error) {
      throw new ImageRejectedError(isPixelLimit(error) ? 'too_many_pixels' : 'corrupt', error);
    }
    if (metadata.format !== DECODER_FORMAT[sniffed]) {
      throw new ImageRejectedError('unsupported_type');
    }
    const { width, height } = metadata;
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
      throw new ImageRejectedError('corrupt');
    }
    if (width * height > IMAGE_UPLOAD.maxInputPixels) {
      throw new ImageRejectedError('too_many_pixels');
    }

    try {
      const { data, info } = await sharp(input, DECODE_OPTIONS)
        .timeout({ seconds: PROCESSING_TIMEOUT_SECONDS })
        .autoOrient()
        .resize({
          width: IMAGE_UPLOAD.maxOutputDimension,
          height: IMAGE_UPLOAD.maxOutputDimension,
          fit: 'inside',
          withoutEnlargement: true,
        })
        // No withMetadata()/keepExif(): the output carries pixels and nothing else.
        .webp({ quality: WEBP_QUALITY, effort: 4 })
        .toBuffer({ resolveWithObject: true });
      return {
        body: data,
        contentType: STORED_IMAGE_CONTENT_TYPE,
        width: info.width,
        height: info.height,
      };
    } catch (error) {
      throw new ImageRejectedError(isPixelLimit(error) ? 'too_many_pixels' : 'corrupt', error);
    }
  });
}

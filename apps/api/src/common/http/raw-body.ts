import type { Request } from 'express';
import { AppError } from '../errors/app-error.ts';

function refuse(reason: string): never {
  throw new AppError('VALIDATION_FAILED', { details: { reason } });
}

/**
 * The length a request declares for its body. `Content-Length` is required
 * (no chunked uploads), must be a plain number, and is bounded up front.
 */
export function declaredBodyLength(req: Request, maxBytes: number): number {
  const declared = req.headers['content-length'];
  if (declared === undefined || !/^(0|[1-9][0-9]{0,15})$/.test(declared)) {
    refuse('content_length_required');
  }
  const length = Number(declared);
  if (length > maxBytes) refuse('body_too_large');
  if (length === 0) refuse('empty_body');
  return length;
}

/**
 * Reads a binary request body into memory, for the one kind of route that
 * takes something other than JSON (an image upload).
 *
 * Called from the HANDLER, so authentication, the origin check, rate limits
 * and authorisation have all run before a single byte is buffered.
 *
 * The declared length bounds the read up front and the HTTP parser holds the
 * client to it. The running count is a second line of defence.
 */
export async function readRawBody(req: Request, maxBytes: number): Promise<Buffer> {
  const length = declaredBodyLength(req, maxBytes);
  const chunks: Buffer[] = [];
  let received = 0;
  try {
    for await (const chunk of req as AsyncIterable<Buffer>) {
      received += chunk.length;
      if (received > maxBytes) break;
      chunks.push(chunk);
    }
  } catch {
    // The client went away in the middle of the upload. Nobody is left to
    // read an answer; this must not look like a server fault.
    refuse('incomplete_body');
  }
  if (received > maxBytes) refuse('body_too_large');
  if (received !== length) refuse('incomplete_body');
  return Buffer.concat(chunks, received);
}

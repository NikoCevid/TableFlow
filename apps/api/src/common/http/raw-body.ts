import type { Request } from 'express';
import { AppError } from '../errors/app-error.ts';

function refuse(reason: string): never {
  throw new AppError('VALIDATION_FAILED', { details: { reason } });
}

/**
 * Reads a binary request body into memory, for the one kind of route that
 * takes something other than JSON (an image upload).
 *
 * Called from the HANDLER, so authentication, the origin check, rate limits
 * and authorisation have all run before a single byte is buffered.
 *
 * `Content-Length` is required and bounds the read up front; the HTTP parser
 * holds the client to it. The running count is a second line of defence.
 */
export async function readRawBody(req: Request, maxBytes: number): Promise<Buffer> {
  const declared = req.headers['content-length'];
  if (declared === undefined || !/^(0|[1-9][0-9]{0,15})$/.test(declared)) {
    refuse('content_length_required');
  }
  const length = Number(declared);
  if (length > maxBytes) refuse('body_too_large');
  if (length === 0) refuse('empty_body');

  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    received += chunk.length;
    if (received > maxBytes) refuse('body_too_large');
    chunks.push(chunk);
  }
  if (received !== length) refuse('incomplete_body');
  return Buffer.concat(chunks, received);
}

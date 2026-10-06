import type { Response } from 'express';

/**
 * Sends an image the API has authorised the caller to see.
 *
 * - The bytes are always a file this server encoded itself (never an upload as
 *   it arrived), and the type is stated and must not be sniffed.
 * - `sandbox` in the CSP: even if a browser were talked into treating the
 *   response as a document, it would run nothing and belong to no origin.
 * - `private`: authorisation is by cookie, so a shared cache must never keep
 *   it. `immutable`: an image id always names the same bytes, so the browser
 *   need not ask again. `Vary: Cookie`: a browser that signs out or moves to
 *   another venue does not reuse what the previous session was allowed to see.
 */
export function sendImage(
  res: Response,
  image: { readonly body: Buffer; readonly contentType: string },
): void {
  res
    .vary('Cookie')
    .status(200)
    .setHeader('Content-Type', image.contentType)
    .setHeader('Content-Length', String(image.body.length))
    .setHeader('X-Content-Type-Options', 'nosniff')
    .setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; sandbox")
    .setHeader('Content-Disposition', 'inline')
    .setHeader('Cache-Control', `private, max-age=${String(IMAGE_CACHE_SECONDS)}, immutable`)
    .end(image.body);
}

export const IMAGE_CACHE_SECONDS = 7 * 24 * 60 * 60;

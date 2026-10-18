/**
 * The Content Security Policy of every page (A-151).
 *
 * Scripts run only with this response's nonce (and what they load, through
 * 'strict-dynamic'): no 'unsafe-inline', so an injected <script> or event
 * handler attribute does not run. Next.js puts the nonce on its own scripts
 * when the page is rendered for the request (every page is dynamic).
 *
 * Styles: <style> and stylesheets need the nonce too; only style ATTRIBUTES
 * are allowed inline (style-src-attr), because React renders `style={...}`
 * (bar heights) as attributes. A style attribute cannot run code.
 */
export function contentSecurityPolicy(options: {
  readonly nonce: string;
  readonly apiOrigin: string;
  /** Pre-signed upload URLs (S3) are on another host: the browser PUTs images there. */
  readonly storageUploadOrigin?: string | undefined;
  readonly development: boolean;
}): string {
  const { nonce, apiOrigin, storageUploadOrigin, development } = options;
  const apiSocketOrigin = apiOrigin.replace(/^http/, 'ws');
  const https = apiOrigin.startsWith('https://');
  return [
    "default-src 'self'",
    // 'unsafe-eval' only in development (React's debugging); never in production.
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${development ? " 'unsafe-eval'" : ''}`,
    `style-src 'self' 'nonce-${nonce}'`,
    // Development injects <style> elements without a nonce (hot reloading);
    // a nonce in the list would make browsers ignore 'unsafe-inline'.
    development
      ? "style-src-elem 'self' 'unsafe-inline'"
      : `style-src-elem 'self' 'nonce-${nonce}'`,
    "style-src-attr 'unsafe-inline'",
    `img-src 'self' data: blob: ${apiOrigin}`,
    "font-src 'self'",
    `connect-src 'self' ${apiOrigin} ${apiSocketOrigin}${storageUploadOrigin === undefined ? '' : ` ${storageUploadOrigin}`}`,
    "media-src 'self' data:",
    "manifest-src 'self'",
    "worker-src 'self'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
    ...(https && !development ? ['upgrade-insecure-requests'] : []),
  ].join('; ');
}

/** 128 random bits, base64: a fresh nonce for one response. */
export function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

import { type NextRequest, NextResponse } from 'next/server';
import { LOCALE_HEADER, chooseLocale } from './i18n/choose-locale.ts';
import { contentSecurityPolicy, newNonce } from './lib/csp.ts';
import { parseApiOrigin, parseStorageUploadOrigin } from './lib/env.ts';
import { THEME_HEADER, chooseTheme } from './lib/theme.ts';

const apiOrigin = parseApiOrigin(process.env.NEXT_PUBLIC_API_ORIGIN);
const storageUploadOrigin = parseStorageUploadOrigin(process.env.NEXT_PUBLIC_STORAGE_UPLOAD_ORIGIN);

/**
 * A fresh nonce and Content Security Policy for every page response. Next.js
 * reads the nonce from the request's CSP header and puts it on its scripts.
 * The page's language (A-216) and theme (A-222) are chosen here too, where the
 * path is known.
 */
export function proxy(request: NextRequest): NextResponse {
  const policy = contentSecurityPolicy({
    nonce: newNonce(),
    apiOrigin,
    storageUploadOrigin,
    development: process.env.NODE_ENV === 'development',
  });
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('Content-Security-Policy', policy);
  requestHeaders.set(
    LOCALE_HEADER,
    chooseLocale({
      pathname: request.nextUrl.pathname,
      cookie: (name) => request.cookies.get(name)?.value,
      acceptLanguage: request.headers.get('accept-language'),
    }),
  );
  requestHeaders.set(
    THEME_HEADER,
    chooseTheme(request.nextUrl.pathname, (name) => request.cookies.get(name)?.value),
  );
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('Content-Security-Policy', policy);
  return response;
}

export const config = {
  matcher: [
    // Pages only: not the hashed static files, which carry no markup.
    {
      source: '/((?!_next/static|_next/image|favicon.ico|icon.svg|icon-maskable.svg).*)',
      // Router prefetches are RSC data, not documents. (A browser's own
      // <link rel=prefetch> of a page is NOT excluded: that HTML needs the CSP.)
      missing: [{ type: 'header', key: 'next-router-prefetch' }],
    },
  ],
};

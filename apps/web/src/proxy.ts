import { type NextRequest, NextResponse } from 'next/server';
import { contentSecurityPolicy, newNonce } from './lib/csp.ts';
import { parseApiOrigin } from './lib/env.ts';

const apiOrigin = parseApiOrigin(process.env.NEXT_PUBLIC_API_ORIGIN);

/**
 * A fresh nonce and Content Security Policy for every page response. Next.js
 * reads the nonce from the request's CSP header and puts it on its scripts.
 */
export function proxy(request: NextRequest): NextResponse {
  const policy = contentSecurityPolicy({
    nonce: newNonce(),
    apiOrigin,
    development: process.env.NODE_ENV === 'development',
  });
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('Content-Security-Policy', policy);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('Content-Security-Policy', policy);
  return response;
}

export const config = {
  matcher: [
    // Pages only: not the hashed static files, which carry no markup.
    {
      source: '/((?!_next/static|_next/image|favicon.ico|icon.svg|icon-maskable.svg).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};

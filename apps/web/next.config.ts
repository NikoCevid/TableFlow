import type { NextConfig } from 'next';
import createNextIntlPlugin from 'next-intl/plugin';
import { parseApiOrigin } from './src/lib/env.ts';

// Fails the build (and `next dev`) at once when the API origin is missing or unsafe.
const apiOrigin = parseApiOrigin(process.env.NEXT_PUBLIC_API_ORIGIN);
const apiSocketOrigin = apiOrigin.replace(/^http/, 'ws');
const development = process.env.NODE_ENV === 'development';
// HTTPS deployments (staging, production) also tell browsers to stay on HTTPS.
const https = apiOrigin.startsWith('https://');

/**
 * A baseline Content Security Policy. Next.js still needs inline scripts for
 * hydration; a nonce-based policy without 'unsafe-inline' is phase 10
 * (security hardening).
 */
const contentSecurityPolicy = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${development ? " 'unsafe-eval'" : ''}`,
  "style-src 'self' 'unsafe-inline'",
  `img-src 'self' data: blob: ${apiOrigin}`,
  "font-src 'self'",
  `connect-src 'self' ${apiOrigin} ${apiSocketOrigin}`,
  "media-src 'self' data:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

const securityHeaders = [
  { key: 'Content-Security-Policy', value: contentSecurityPolicy },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  ...(https && !development
    ? [{ key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' }]
    : []),
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  {
    key: 'Permissions-Policy',
    value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
  },
];

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Workspace packages are TypeScript sources.
  transpilePackages: [
    '@tableflow/api-client',
    '@tableflow/shared',
    '@tableflow/types',
    '@tableflow/ui',
    '@tableflow/validation',
  ],
  headers() {
    return Promise.resolve([{ source: '/:path*', headers: securityHeaders }]);
  },
};

export default createNextIntlPlugin('./src/i18n/request.ts')(config);

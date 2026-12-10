import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';
import createNextIntlPlugin from 'next-intl/plugin';
import { parseApiOrigin, parseStorageUploadOrigin } from './src/lib/env.ts';

// Fails the build (and `next dev`) at once when the API origin is missing or unsafe.
const apiOrigin = parseApiOrigin(process.env.NEXT_PUBLIC_API_ORIGIN);
// Validated at build time too (src/proxy.ts uses it in the CSP).
parseStorageUploadOrigin(process.env.NEXT_PUBLIC_STORAGE_UPLOAD_ORIGIN);
const development = process.env.NODE_ENV === 'development';
// HTTPS deployments (staging, production) also tell browsers to stay on HTTPS.
const https = apiOrigin.startsWith('https://');

// The Content Security Policy (with a nonce per response) is set in src/proxy.ts.

const securityHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  ...(https && !development
    ? [{ key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' }]
    : []),
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  {
    // geolocation=(self) (A-213 B15): a venue may ask guests whether they are
    // in the café before they order; only this origin's own pages may ask,
    // never a frame of another. The policy is the document's, fixed when it
    // loads, and the guest reaches the basket by client navigation: it cannot
    // be granted to the basket alone.
    key: 'Permissions-Policy',
    value: 'camera=(), microphone=(), geolocation=(self), payment=(), usb=(), interest-cohort=()',
  },
];

// Container images (Dockerfile) build a self-contained server: NEXT_OUTPUT=standalone.
// The repository root is the tracing root, so workspace packages are included.
const standalone = process.env.NEXT_OUTPUT === 'standalone';

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  ...(standalone
    ? {
        output: 'standalone' as const,
        outputFileTracingRoot: fileURLToPath(new URL('../../', import.meta.url)),
      }
    : {}),
  // Workspace packages are TypeScript sources.
  transpilePackages: [
    '@tableflow/api-client',
    '@tableflow/config',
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

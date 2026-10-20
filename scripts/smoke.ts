import { parseArgs } from 'node:util';

/**
 * Post-deployment smoke test (phase 12): run against a deployed environment
 * right after every deployment, from CI or by hand.
 *
 *   pnpm smoke --api https://api.staging.example.hr --web https://app.staging.example.hr
 *
 * Optional sign-in check with a dedicated account that has NO venue data
 * access (SMOKE_EMAIL / SMOKE_PASSWORD in the environment, never arguments):
 * the session cookie must be the __Host- one, Secure and HttpOnly, and is
 * signed out again at the end.
 *
 * `--allow-http` is for a local rehearsal only (no TLS terminator); it skips
 * the checks that only make sense over https. `--production` additionally
 * requires the API documentation to be switched off.
 *
 * It only reads, except for that one sign-in/sign-out. Exit code 1 when any
 * check fails; every line says which.
 */

const { values } = parseArgs({
  options: {
    api: { type: 'string' },
    web: { type: 'string' },
    'allow-http': { type: 'boolean', default: false },
    production: { type: 'boolean', default: false },
    timeout: { type: 'string', default: '10000' },
  },
});

const apiOrigin = values.api?.replace(/\/$/, '');
const webOrigin = values.web?.replace(/\/$/, '');
if (apiOrigin === undefined || webOrigin === undefined) {
  process.stderr.write(
    'usage: smoke.ts --api <origin> --web <origin> [--production] [--allow-http]\n',
  );
  process.exit(2);
}
const https = apiOrigin.startsWith('https://') && webOrigin.startsWith('https://');
if (!https && !values['allow-http']) {
  process.stderr.write('both origins must be https (or pass --allow-http for a local rehearsal)\n');
  process.exit(2);
}
const API = `${apiOrigin}/api/v1`;
const timeoutMs = Number(values.timeout);

interface Result {
  readonly name: string;
  readonly ok: boolean;
  readonly detail?: string;
}
const results: Result[] = [];

async function check(name: string, fn: () => Promise<string | undefined>): Promise<void> {
  try {
    const problem = await fn();
    results.push(problem === undefined ? { name, ok: true } : { name, ok: false, detail: problem });
  } catch (error) {
    results.push({ name, ok: false, detail: error instanceof Error ? error.message : 'failed' });
  }
}

function get(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), ...init });
}

const expectStatus = (response: Response, ...wanted: number[]) =>
  wanted.includes(response.status)
    ? undefined
    : `HTTP ${String(response.status)}, expected ${wanted.join(' or ')}`;

function header(response: Response, name: string): string {
  return response.headers.get(name) ?? '';
}

// ---- API ------------------------------------------------------------------

await check('API is alive (/health)', async () => expectStatus(await get(`${API}/health`), 200));

await check('API is ready: database and Redis (/ready)', async () => {
  const response = await get(`${API}/ready`);
  const body = (await response.json()) as { checks?: Record<string, string> };
  return (
    expectStatus(response, 200) ??
    (body.checks?.postgres === 'ok' && body.checks.redis === 'ok'
      ? undefined
      : 'a dependency is not ok')
  );
});

await check('API errors have the standard shape and no stack', async () => {
  const response = await get(`${API}/definitely-not-a-route`);
  const text = await response.text();
  const body = JSON.parse(text) as { error?: { code?: string; request_id?: string } };
  if (response.status !== 404) return `HTTP ${String(response.status)}`;
  if (body.error?.code !== 'NOT_FOUND' || typeof body.error.request_id !== 'string') {
    return 'not { error: { code, request_id } }';
  }
  return /at .+\(.+:\d+:\d+\)|node_modules/.test(text)
    ? 'response contains a stack trace'
    : undefined;
});

await check('API security headers', async () => {
  const response = await get(`${API}/health`);
  const missing: string[] = [];
  if (header(response, 'x-content-type-options') !== 'nosniff') missing.push('nosniff');
  if (header(response, 'x-frame-options').toUpperCase() !== 'DENY')
    missing.push('X-Frame-Options DENY');
  if (header(response, 'x-powered-by') !== '') missing.push('X-Powered-By present');
  if (https && !header(response, 'strict-transport-security').includes('max-age='))
    missing.push('HSTS');
  return missing.length === 0 ? undefined : missing.join(', ');
});

await check('API answers CORS only for the web origin', async () => {
  const preflight = (origin: string) =>
    get(`${API}/auth/login`, {
      method: 'OPTIONS',
      headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' },
    });
  const own = header(await preflight(webOrigin), 'access-control-allow-origin');
  const foreign = header(await preflight('https://evil.example'), 'access-control-allow-origin');
  if (own !== webOrigin) return `own origin not allowed (${own || 'none'})`;
  return foreign === '' ? undefined : `a foreign origin is allowed (${foreign})`;
});

await check('API refuses a state change from another site (CSRF)', async () => {
  const response = await get(`${API}/auth/login`, {
    method: 'POST',
    headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'nobody@example.invalid', password: 'x'.repeat(12) }),
  });
  const body = (await response.json()) as { error?: { code?: string } };
  return response.status === 403 && body.error?.code === 'ORIGIN_REJECTED'
    ? undefined
    : `HTTP ${String(response.status)} ${body.error?.code ?? ''}`;
});

await check(
  values.production ? 'API documentation is switched off' : 'API documentation responds',
  async () => {
    const response = await get(`${apiOrigin}/api/openapi.json`);
    return values.production ? expectStatus(response, 404) : expectStatus(response, 200);
  },
);

// ---- web --------------------------------------------------------------------

await check('Web sign-in page with a strict, per-response CSP', async () => {
  const first = await get(`${webOrigin}/login`);
  const second = await get(`${webOrigin}/login`);
  if (first.status !== 200) return `HTTP ${String(first.status)}`;
  const csp = header(first, 'content-security-policy');
  const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
  const nextNonce = /'nonce-([^']+)'/.exec(header(second, 'content-security-policy'))?.[1];
  const problems: string[] = [];
  if (nonce === undefined) problems.push('no nonce');
  if (nonce !== undefined && nonce === nextNonce) problems.push('nonce repeated');
  if (/script-src[^;]*'unsafe-(inline|eval)'/.test(csp)) problems.push('unsafe script-src');
  if (!csp.includes(apiOrigin)) problems.push('API origin missing from connect-src');
  if (header(first, 'x-frame-options').toUpperCase() !== 'DENY') problems.push('X-Frame-Options');
  if (https && !header(first, 'strict-transport-security').includes('max-age='))
    problems.push('HSTS');
  if (header(first, 'x-powered-by') !== '') problems.push('X-Powered-By present');
  return problems.length === 0 ? undefined : problems.join(', ');
});

await check('Web guest landing for an unknown code does not fail', async () =>
  expectStatus(await get(`${webOrigin}/t/${'A'.repeat(43)}`), 200),
);

// ---- optional sign-in ----------------------------------------------------------

const email = process.env.SMOKE_EMAIL;
const password = process.env.SMOKE_PASSWORD;
if (email !== undefined && password !== undefined) {
  await check('Sign-in sets the hardened session cookie; sign-out ends it', async () => {
    const login = await get(`${API}/auth/login`, {
      method: 'POST',
      headers: { Origin: webOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    if (login.status !== 200) return `sign-in HTTP ${String(login.status)}`;
    const cookie = login.headers
      .getSetCookie()
      .find((value) => /^(__Host-)?tf_session=/.test(value));
    if (cookie === undefined) return 'no session cookie';
    const problems: string[] = [];
    if (https && !cookie.startsWith('__Host-tf_session=')) problems.push('not __Host-');
    if (https && !/;\s*Secure/i.test(cookie)) problems.push('not Secure');
    if (!/;\s*HttpOnly/i.test(cookie)) problems.push('not HttpOnly');
    if (!/;\s*SameSite=Lax/i.test(cookie)) problems.push('not SameSite=Lax');
    const pair = cookie.split(';')[0] ?? '';
    const me = await get(`${API}/auth/me`, { headers: { Cookie: pair } });
    // 403 MFA_REQUIRED is a valid answer for an account that still has to verify.
    if (me.status !== 200 && me.status !== 403) problems.push(`/auth/me HTTP ${String(me.status)}`);
    const logout = await get(`${API}/auth/logout`, {
      method: 'POST',
      headers: { Origin: webOrigin, Cookie: pair },
    });
    if (logout.status !== 204) problems.push(`sign-out HTTP ${String(logout.status)}`);
    const after = await get(`${API}/auth/me`, { headers: { Cookie: pair } });
    if (after.status !== 401) problems.push('session still valid after sign-out');
    return problems.length === 0 ? undefined : problems.join(', ');
  });
}

for (const result of results) {
  process.stdout.write(
    `${result.ok ? 'ok  ' : 'FAIL'} ${result.name}${result.detail === undefined ? '' : `: ${result.detail}`}\n`,
  );
}
const failed = results.filter((result) => !result.ok).length;
process.stdout.write(
  `\n${String(results.length - failed)}/${String(results.length)} checks passed\n`,
);
process.exit(failed === 0 ? 0 : 1);

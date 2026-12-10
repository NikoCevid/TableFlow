/**
 * What the browser says about an error in our code (A-217). Pure: the
 * component ErrorReporting listens and sends.
 *
 * It goes to our own API (POST /client-errors), never to a third party, and
 * carries the error's name, message and stack and the page's pattern. The
 * API scrubs message and stack; what is never put in here needs no scrubbing:
 * no address of the page, no user, no venue, nothing typed.
 */
export interface ClientErrorReport {
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  readonly page: string;
}

/** Reports of one page load: a loop of errors must not become a loop of requests. */
export const MAX_REPORTS = 5;

/** `/t/abc...` → `/t/[token]`, `/venues/0199.../orders` → `/venues/[id]/orders`. */
export function pagePattern(pathname: string): string {
  const segments = pathname.split('/').filter((segment) => segment !== '');
  if (segments[0] === 't' && segments.length > 1) return '/t/[token]';
  return `/${segments
    .slice(0, 8)
    .map((segment) => (/^[a-z][a-z-]{0,30}$/.test(segment) ? segment : '[id]'))
    .join('/')}`;
}

/**
 * Not errors of ours: the network came and went, a request was cancelled on
 * purpose, the browser's own notice about layout, a script of an extension.
 */
const NOISE =
  /^(Failed to fetch|Load failed|NetworkError|Network request failed|Script error\.?|ResizeObserver loop|The operation was aborted|signal is aborted)/i;
const EXTENSION = /(?:chrome|moz|safari-web)-extension:/;

export function clientErrorReport(error: unknown, pathname: string): ClientErrorReport | undefined {
  if (!(error instanceof Error) || error.name === 'AbortError') return undefined;
  const stack = error.stack ?? '';
  if (NOISE.test(error.message) || EXTENSION.test(stack)) return undefined;
  return {
    name: /^[A-Za-z]{1,60}$/.test(error.name) ? error.name : 'Error',
    message: error.message.slice(0, 1000),
    ...(stack === '' ? {} : { stack: stack.slice(0, 8000) }),
    page: pagePattern(pathname),
  };
}

/**
 * ErrorReporter port (phase 13, A-174) and a Sentry adapter that speaks the
 * envelope protocol over plain fetch (no vendor SDK, nothing auto-captured).
 *
 * Off unless SENTRY_DSN is set. What leaves the process is deliberately thin:
 * the error type, a scrubbed message, the stack frames (file, function, line)
 * and a few tags (service, route pattern, job name, request id). Never request
 * data: no URL, headers, cookies, body, user, IP address or local variables.
 *
 * EXTERNAL VALIDATION REQUIRED: the error-tracking vendor's DPA and EU data
 * residency are the operator's decision (docs/PRIVACY.md).
 *
 * Exported from `@tableflow/shared/error-reporting` only (server side: the
 * API, the worker and the web app's own server); it is not part of the main
 * entry point the browser code imports. A browser's errors reach it through
 * the API (POST /client-errors, A-217).
 */

export interface ErrorContext {
  /** Route PATTERN (never the raw URL). */
  readonly route?: string;
  readonly requestId?: string;
  readonly job?: string;
  /** Short machine-readable reason, e.g. "unhandled_error". */
  readonly kind?: string;
  /** The part of the product it happened in, when not the reporter's own. */
  readonly service?: string;
}

export interface ErrorReporter {
  /** Fire and forget: never throws, never blocks the caller. */
  report(error: unknown, context?: ErrorContext): void;
  /** Waits for reports in flight (bounded), e.g. before the process exits. */
  flush(): Promise<void>;
}

export const noopErrorReporter: ErrorReporter = {
  report: () => undefined,
  flush: () => Promise.resolve(),
};

const REDACTED = '[redacted]';

/** Patterns that may carry personal data or secrets inside an error message. */
const SCRUB_PATTERNS: readonly RegExp[] = [
  // e-mail addresses
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  // URLs with credentials or query strings: drop them entirely
  /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi,
  // Postgres "Key (column)=(value)" details
  /=\([^)]*\)/g,
  // coordinates (a guest's or a venue's location): three decimals or more
  /-?\b\d{1,3}[.,]\d{3,}\b/g,
  // IPv4 / IPv6 addresses
  /\b\d{1,3}(?:\.\d{1,3}){3}\b/g,
  /\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b/gi,
  // phone numbers: eight digits or more, however they are grouped
  /\+?\b\d(?:[\s/-]?\d){7,}\b/g,
  // long hex strings (hashes, keys) and long base64/base64url runs (tokens)
  /\b[0-9a-f]{32,}\b/gi,
  /[A-Za-z0-9+/_-]{24,}={0,2}/g,
  // quoted values ("...", '...', `...`, „...“) often echo input
  /"[^"]{1,2000}"/g,
  /'[^']{1,2000}'/g,
  /`[^`]{1,2000}`/g,
  /[„“][^“”]{1,2000}[“”]/g,
  // name: value and name=value of what must never leave, quoted or not
  /\b(?:password|lozinka|token|secret|cookie|authorization|note|napomena|latitude|longitude|lat|lng)\b\s*[:=]\s*[^,;}\n]+/gi,
];

const MAX_MESSAGE = 1000;
const MAX_FRAMES = 50;
const MAX_CAUSES = 3;

export function scrubMessage(message: string): string {
  let scrubbed = message;
  for (const pattern of SCRUB_PATTERNS) scrubbed = scrubbed.replace(pattern, REDACTED);
  return scrubbed.length > MAX_MESSAGE ? `${scrubbed.slice(0, MAX_MESSAGE)}…` : scrubbed;
}

interface StackFrame {
  readonly function?: string;
  readonly filename: string;
  readonly lineno?: number;
  readonly colno?: number;
  readonly in_app: boolean;
}

/** Chrome, Edge, Node.js: `at fn (file:10:5)`. A line without a position is not a frame. */
const V8_FRAME = /^\s*at (?:(.+?) \()?(\S+?):(\d+)(?::(\d+))?\)?$/;
/** Safari, Firefox: `fn@file:10:5`. */
const WEBKIT_FRAME = /^(?:([^@\s]*)@)?(https?:\S+?):(\d+)(?::(\d+))?$/;
/** Code of ours: modules on the server, hashed script files in the browser. */
const CODE_FILE = /^(?:node:|file:\/\/\/|[A-Za-z]:[\\/]|\/|webpack)/;

/**
 * Where a frame's code is. In the browser a page itself can be the "file", and
 * its address may hold a table's code (/t/<token>): only our script files keep
 * their path, without host and query.
 */
function frameFile(file: string): string {
  if (!/^https?:/.test(file)) return CODE_FILE.test(file) ? file : REDACTED;
  const path = file.replace(/^https?:\/\/[^/]*/, '').replace(/[?#].*$/, '');
  return path.startsWith('/_next/static/') ? path : '[page]';
}

/** V8 stack lines → Sentry frames (oldest call first). Paths only, no source. */
export function parseStack(stack: string | undefined, message = ''): StackFrame[] {
  if (stack === undefined) return [];
  const frames: StackFrame[] = [];
  // The stack starts with the message, which may have lines that look like frames.
  const lines = (message === '' ? stack : stack.replace(message, '')).split('\n');
  for (const line of lines) {
    const match = V8_FRAME.exec(line) ?? WEBKIT_FRAME.exec(line);
    if (match === null) continue;
    const [, name, location, lineNo, colNo] = match;
    if (location === undefined) continue;
    const file = frameFile(location);
    const fn = name === undefined || name === '' ? undefined : name.slice(0, 200);
    frames.push({
      ...(fn === undefined ? {} : { function: fn }),
      filename: file,
      ...(lineNo === undefined ? {} : { lineno: Number(lineNo) }),
      ...(colNo === undefined ? {} : { colno: Number(colNo) }),
      in_app: !file.includes('node_modules') && !file.startsWith('node:'),
    });
    if (frames.length >= MAX_FRAMES) break;
  }
  return frames.reverse();
}

function exceptionValues(error: unknown) {
  const values: Record<string, unknown>[] = [];
  let current: unknown = error;
  for (let depth = 0; depth <= MAX_CAUSES && current !== undefined; depth += 1) {
    if (current instanceof Error) {
      values.push({
        type: current.name,
        value: scrubMessage(current.message),
        stacktrace: { frames: parseStack(current.stack, current.message) },
      });
      current = current.cause;
    } else {
      // Not an Error: say only what kind of value it was.
      values.push({ type: typeof current, value: REDACTED });
      current = undefined;
    }
  }
  // Sentry lists the outermost exception last.
  return values.reverse();
}

export interface SentryDsn {
  readonly endpoint: string;
  readonly publicKey: string;
}

export function parseSentryDsn(dsn: string): SentryDsn {
  const url = new URL(dsn);
  const project = url.pathname.replace(/^\//, '');
  if (url.protocol !== 'https:' || url.username === '' || !/^\d+$/.test(project)) {
    throw new Error('invalid Sentry DSN');
  }
  return {
    endpoint: `https://${url.host}/api/${project}/envelope/`,
    publicKey: decodeURIComponent(url.username),
  };
}

export interface SentryReporterOptions {
  readonly dsn: string;
  readonly service: string;
  readonly environment: string;
  readonly release?: string;
  /** Reports beyond this per minute are dropped (an error storm must not become a bill or a DoS). */
  readonly maxPerMinute?: number;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  /** Called when a report is dropped or cannot be delivered (log it; never re-report). */
  readonly onDropped?: (reason: 'rate_limited' | 'delivery_failed') => void;
}

export class SentryErrorReporter implements ErrorReporter {
  private readonly target: SentryDsn;
  private readonly inFlight = new Set<Promise<void>>();
  /** One budget per service: an error storm in browsers must not hide the API's errors. */
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(private readonly options: SentryReporterOptions) {
    this.target = parseSentryDsn(options.dsn);
  }

  report(error: unknown, context: ErrorContext = {}): void {
    try {
      const now = (this.options.now ?? Date.now)();
      const service = context.service ?? this.options.service;
      let window = this.windows.get(service);
      if (window === undefined || now - window.start >= 60_000) {
        window = { start: now, count: 0 };
        this.windows.set(service, window);
      }
      if (window.count >= (this.options.maxPerMinute ?? 30)) {
        this.options.onDropped?.('rate_limited');
        return;
      }
      window.count += 1;
      const delivery = this.send(this.envelope(error, context, now)).finally(() => {
        this.inFlight.delete(delivery);
      });
      this.inFlight.add(delivery);
    } catch {
      this.options.onDropped?.('delivery_failed');
    }
  }

  async flush(): Promise<void> {
    await Promise.allSettled([...this.inFlight]);
  }

  private envelope(error: unknown, context: ErrorContext, now: number): string {
    const eventId = crypto.randomUUID().replaceAll('-', '');
    const service = context.service ?? this.options.service;
    const tags: Record<string, string> = { service };
    if (context.route !== undefined) tags.route = context.route;
    if (context.job !== undefined) tags.job = context.job;
    if (context.kind !== undefined) tags.kind = context.kind;
    if (context.requestId !== undefined) tags.request_id = context.requestId;
    const event = {
      event_id: eventId,
      timestamp: now / 1000,
      platform: 'node',
      level: 'error',
      logger: service,
      environment: this.options.environment,
      ...(this.options.release === undefined ? {} : { release: this.options.release }),
      tags,
      exception: { values: exceptionValues(error) },
    };
    const sentAt = new Date(now).toISOString();
    return [
      JSON.stringify({ event_id: eventId, sent_at: sentAt }),
      JSON.stringify({ type: 'event' }),
      JSON.stringify(event),
    ].join('\n');
  }

  private async send(body: string): Promise<void> {
    try {
      const response = await (this.options.fetch ?? fetch)(this.target.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-sentry-envelope',
          'x-sentry-auth': `Sentry sentry_version=7, sentry_key=${this.target.publicKey}, sentry_client=tableflow/1.0`,
        },
        body,
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 5000),
      });
      if (!response.ok) this.options.onDropped?.('delivery_failed');
    } catch {
      this.options.onDropped?.('delivery_failed');
    }
  }
}

import { describe, expect, it, vi } from 'vitest';
import {
  SentryErrorReporter,
  noopErrorReporter,
  parseSentryDsn,
  parseStack,
  scrubMessage,
} from './error-reporting.ts';

const DSN = 'https://publickey123@o1.ingest.de.sentry.io/4507';

interface Captured {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly lines: unknown[];
}

function capturingFetch(status = 200) {
  const captured: Captured[] = [];
  const fake = vi.fn((url: string, init?: RequestInit & { body?: string }) => {
    captured.push({
      url,
      headers: init?.headers as Record<string, string>,
      lines: (init?.body ?? '').split('\n').map((line) => JSON.parse(line) as unknown),
    });
    return Promise.resolve(new Response(null, { status }));
  });
  return { captured, fake: fake as unknown as typeof fetch };
}

describe('parseSentryDsn()', () => {
  it('derives the envelope endpoint and the public key', () => {
    expect(parseSentryDsn(DSN)).toEqual({
      endpoint: 'https://o1.ingest.de.sentry.io/api/4507/envelope/',
      publicKey: 'publickey123',
    });
  });

  it('rejects anything but an https DSN with a key and a numeric project', () => {
    for (const dsn of [
      'http://key@host/1',
      'https://host/1',
      'https://key@host/project',
      'https://key@host/',
    ]) {
      expect(() => parseSentryDsn(dsn)).toThrow('invalid Sentry DSN');
    }
  });
});

describe('scrubMessage()', () => {
  it('removes e-mails, URLs, key values, addresses, tokens, hashes and quoted input', () => {
    const scrubbed = scrubMessage(
      [
        'login for ana.horvat@example.hr failed',
        'connect to postgresql://app:pw@db.internal:5432/tf refused',
        'duplicate key: Key (email)=(ana@example.hr) already exists',
        'from 203.0.113.7 and 2001:db8:0:0:0:0:2:1',
        `token ${'a'.repeat(43)} and hash ${'f'.repeat(64)}`,
        'value "Kava s mlijekom" and \'secret\'',
      ].join(' | '),
    );
    for (const leaked of [
      'ana.horvat',
      'example.hr',
      'pw@',
      'db.internal',
      '203.0.113.7',
      '2001:db8',
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      'ffffffffffffffffffffffffffff',
      'Kava',
      'secret',
    ]) {
      expect(scrubbed).not.toContain(leaked);
    }
    expect(scrubbed).toContain('login for [redacted] failed');
    expect(scrubbed).toContain('already exists');
  });

  it('caps the length', () => {
    expect(scrubMessage('x '.repeat(2000)).length).toBeLessThanOrEqual(1001);
  });
});

describe('parseStack()', () => {
  it('turns V8 frames into Sentry frames, oldest first, marking library code', () => {
    const frames = parseStack(
      [
        'Error: boom',
        '    at OrdersService.place (file:///app/dist/main.mjs:10:5)',
        '    at async Router.handle (/app/node_modules/express/lib/router.js:20:7)',
        '    at node:internal/process/task_queues:95:5',
      ].join('\n'),
    );
    expect(frames).toEqual([
      { filename: 'node:internal/process/task_queues', lineno: 95, colno: 5, in_app: false },
      {
        function: 'async Router.handle',
        filename: '/app/node_modules/express/lib/router.js',
        lineno: 20,
        colno: 7,
        in_app: false,
      },
      {
        function: 'OrdersService.place',
        filename: 'file:///app/dist/main.mjs',
        lineno: 10,
        colno: 5,
        in_app: true,
      },
    ]);
  });
});

describe('SentryErrorReporter', () => {
  const reporter = (fake: typeof fetch, extra: object = {}) =>
    new SentryErrorReporter({
      dsn: DSN,
      service: 'tableflow-api',
      environment: 'staging',
      fetch: fake,
      ...extra,
    });

  it('sends one envelope with the error, its causes and the tags, and no request data', async () => {
    const { captured, fake } = capturingFetch();
    const sentry = reporter(fake);
    const error = new Error('insert failed for ana@example.hr', {
      cause: new TypeError('cannot read properties of undefined'),
    });
    sentry.report(error, {
      route: '/api/v1/guest/orders',
      requestId: '0191c9c0-0000-7000-8000-000000000000',
      kind: 'unhandled_error',
    });
    await sentry.flush();

    expect(captured).toHaveLength(1);
    const [sent] = captured;
    expect(sent?.url).toBe('https://o1.ingest.de.sentry.io/api/4507/envelope/');
    expect(sent?.headers['x-sentry-auth']).toContain('sentry_key=publickey123');
    expect(sent?.headers['content-type']).toBe('application/x-sentry-envelope');
    const [header, item, event] = sent?.lines as [
      { event_id: string },
      { type: string },
      Record<string, unknown>,
    ];
    expect(header.event_id).toMatch(/^[0-9a-f]{32}$/);
    expect(item).toEqual({ type: 'event' });
    expect(event).toMatchObject({
      event_id: header.event_id,
      level: 'error',
      platform: 'node',
      environment: 'staging',
      tags: {
        service: 'tableflow-api',
        route: '/api/v1/guest/orders',
        kind: 'unhandled_error',
        request_id: '0191c9c0-0000-7000-8000-000000000000',
      },
    });
    const values = (event.exception as { values: { type: string; value: string }[] }).values;
    expect(values.map((value) => value.type)).toEqual(['TypeError', 'Error']);
    expect(values[1]?.value).toBe('insert failed for [redacted]');
    const json = JSON.stringify(event);
    expect(json).not.toContain('ana@example.hr');
    for (const key of ['request', 'user', 'contexts', 'extra', 'breadcrumbs', 'server_name']) {
      expect(event).not.toHaveProperty(key);
    }
  });

  it('says only the type of a thrown non-Error value', async () => {
    const { captured, fake } = capturingFetch();
    const sentry = reporter(fake);
    sentry.report({ password: 'hunter2' });
    await sentry.flush();
    expect(JSON.stringify(captured[0]?.lines)).not.toContain('hunter2');
  });

  it('drops reports beyond the per-minute cap, and starts again in the next minute', async () => {
    const { captured, fake } = capturingFetch();
    let now = 1_000_000;
    const dropped = vi.fn();
    const sentry = reporter(fake, { maxPerMinute: 3, now: () => now, onDropped: dropped });
    for (let index = 0; index < 10; index += 1) sentry.report(new Error('storm'));
    await sentry.flush();
    expect(captured).toHaveLength(3);
    expect(dropped).toHaveBeenCalledTimes(7);
    expect(dropped).toHaveBeenCalledWith('rate_limited');
    now += 60_000;
    sentry.report(new Error('later'));
    await sentry.flush();
    expect(captured).toHaveLength(4);
  });

  it('never throws when delivery fails, is refused or hangs', async () => {
    const dropped = vi.fn();
    const failing = reporter(() => Promise.reject(new Error('network down')), {
      onDropped: dropped,
    });
    failing.report(new Error('x'));
    await failing.flush();
    const refused = reporter(capturingFetch(429).fake, { onDropped: dropped });
    refused.report(new Error('x'));
    await refused.flush();
    const hanging = reporter(
      ((_url: unknown, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('aborted'));
          });
        })) as unknown as typeof fetch,
      { onDropped: dropped, timeoutMs: 50 },
    );
    hanging.report(new Error('x'));
    await hanging.flush();
    expect(dropped).toHaveBeenCalledTimes(3);
    expect(dropped).toHaveBeenNthCalledWith(1, 'delivery_failed');
  });

  it('the no-op reporter does nothing', async () => {
    expect(() => {
      noopErrorReporter.report(new Error('x'));
    }).not.toThrow();
    await expect(noopErrorReporter.flush()).resolves.toBeUndefined();
  });
});

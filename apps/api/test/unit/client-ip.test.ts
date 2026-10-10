import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { clientIp } from '../../src/modules/realtime/client-ip.ts';

const request = (remote: string | undefined, forwarded?: string | string[]) =>
  ({
    socket: { remoteAddress: remote },
    headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
  }) as unknown as IncomingMessage;

describe('clientIp (Express "trust proxy = <hops>" semantics)', () => {
  it('with no trusted proxy, X-Forwarded-For is ignored entirely', () => {
    expect(clientIp(request('10.0.0.1', '1.2.3.4'), 0)).toBe('10.0.0.1');
  });

  it('with one trusted proxy, the address that proxy saw (the right-most forwarded entry)', () => {
    // A client may prepend anything it likes; only the proxy's own entry counts.
    expect(clientIp(request('10.0.0.1', 'forged, 203.0.113.7'), 1)).toBe('203.0.113.7');
  });

  it('with two trusted proxies, two steps in', () => {
    expect(clientIp(request('10.0.0.1', 'forged, 203.0.113.7, 10.0.0.2'), 2)).toBe('203.0.113.7');
  });

  it('a chain shorter than the hops gives its last entry', () => {
    expect(clientIp(request('10.0.0.1', '203.0.113.7'), 5)).toBe('203.0.113.7');
    expect(clientIp(request('10.0.0.1'), 3)).toBe('10.0.0.1');
  });

  it('repeated headers are one list', () => {
    expect(clientIp(request('10.0.0.1', ['forged', '203.0.113.7']), 1)).toBe('203.0.113.7');
  });

  it('no socket address at all', () => {
    expect(clientIp(request(undefined), 0)).toBeUndefined();
  });
});

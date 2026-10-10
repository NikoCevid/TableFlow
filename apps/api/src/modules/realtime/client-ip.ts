import type { IncomingMessage } from 'node:http';

/**
 * The client address of a raw HTTP request (a realtime handshake does not go
 * through Express), with exactly Express's rule for `trust proxy = <hops>`:
 * walk the chain [socket address, X-Forwarded-For right to left] and take the
 * entry `hops` steps in, or the last one if the chain is shorter.
 *
 * With the wrong number of hops a client could forge X-Forwarded-For and dodge
 * per-IP limits, which is why this mirrors the HTTP side exactly (and is tested
 * against it).
 */
export function clientIp(req: IncomingMessage, trustProxyHops: number): string | undefined {
  const chain: string[] = [];
  const remote = req.socket.remoteAddress;
  if (remote !== undefined) chain.push(remote);
  if (trustProxyHops > 0) {
    const header = req.headers['x-forwarded-for'];
    const value = Array.isArray(header) ? header.join(',') : header;
    if (value !== undefined) {
      const forwarded = value
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry !== '');
      chain.push(...forwarded.reverse());
    }
  }
  if (chain.length === 0) return undefined;
  return chain[Math.min(trustProxyHops, chain.length - 1)];
}

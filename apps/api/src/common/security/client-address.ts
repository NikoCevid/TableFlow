import { isIPv4, isIPv6 } from 'node:net';

/**
 * The key a client address is counted and hashed under.
 *
 * An IPv4 address is one subscriber (or one NAT). An IPv6 subscriber, however,
 * is handed a whole /64 and can use a new address for every request, so an
 * IPv6 address is reduced to its /64 prefix: per-IP rate limits and per-IP
 * session caps then apply to the network, not to an address the client picks.
 * IPv4-mapped IPv6 addresses (::ffff:a.b.c.d) count as the IPv4 address.
 *
 * Anything that is not an IP address at all maps to one shared key ("unknown"),
 * which is the conservative choice: such requests all share one budget.
 */
export function clientAddressKey(ip: string | undefined): string {
  if (ip === undefined) return 'unknown';
  const address = ip.trim().toLowerCase();
  if (isIPv4(address)) return address;
  if (!isIPv6(address)) return 'unknown';

  // Drop a zone id (fe80::1%eth0) and expand an embedded IPv4 tail to two groups.
  let text = address.split('%')[0] ?? address;
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (isIPv4(tail)) {
    const [a, b, c, d] = tail.split('.').map(Number) as [number, number, number, number];
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }

  const [head = '', rest] = text.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = rest === undefined || rest === '' ? [] : rest.split(':');
  const missing = rest === undefined ? 0 : 8 - left.length - right.length;
  const groups = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right].map(
    (group) => Number.parseInt(group, 16),
  );
  if (groups.length !== 8 || groups.some((group) => Number.isNaN(group))) return 'unknown';

  const isMappedIpv4 = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  if (isMappedIpv4) {
    const high = groups[6] ?? 0;
    const low = groups[7] ?? 0;
    return `${String(high >> 8)}.${String(high & 0xff)}.${String(low >> 8)}.${String(low & 0xff)}`;
  }
  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(':')}::/64`;
}

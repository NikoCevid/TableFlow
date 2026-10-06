import { describe, expect, it } from 'vitest';
import { clientAddressKey } from '../../src/common/security/client-address.ts';

describe('clientAddressKey', () => {
  it('keeps an IPv4 address as it is', () => {
    expect(clientAddressKey('203.0.113.7')).toBe('203.0.113.7');
    expect(clientAddressKey(' 127.0.0.1 ')).toBe('127.0.0.1');
  });

  it('reduces an IPv6 address to its /64: one subscriber, one key', () => {
    const key = clientAddressKey('2001:db8:1234:5678:1:2:3:4');
    expect(key).toBe('2001:db8:1234:5678::/64');
    for (const sameNetwork of [
      '2001:db8:1234:5678::1',
      '2001:db8:1234:5678:ffff:ffff:ffff:ffff',
      '2001:0DB8:1234:5678:0000:0000:0000:0001',
      '2001:db8:1234:5678:9:8:7:6%eth0',
    ]) {
      expect(clientAddressKey(sameNetwork), sameNetwork).toBe(key);
    }
    expect(clientAddressKey('2001:db8:1234:5679::1')).not.toBe(key);
  });

  it('handles compressed forms', () => {
    expect(clientAddressKey('::1')).toBe('0:0:0:0::/64');
    expect(clientAddressKey('::')).toBe('0:0:0:0::/64');
    expect(clientAddressKey('fe80::1')).toBe('fe80:0:0:0::/64');
    expect(clientAddressKey('2001:db8::')).toBe('2001:db8:0:0::/64');
    expect(clientAddressKey('1:2:3:4:5:6:7:8')).toBe('1:2:3:4::/64');
  });

  it('treats an IPv4-mapped IPv6 address as the IPv4 address', () => {
    expect(clientAddressKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(clientAddressKey('::ffff:cb00:7107')).toBe('203.0.113.7');
    expect(clientAddressKey('0:0:0:0:0:ffff:cb00:7107')).toBe('203.0.113.7');
  });

  it('other IPv6 addresses with an IPv4 tail are still reduced to their /64', () => {
    expect(clientAddressKey('64:ff9b::203.0.113.7')).toBe('64:ff9b:0:0::/64');
  });

  it.each([
    undefined,
    '',
    'unknown',
    'not-an-ip',
    '999.1.1.1',
    '1.2.3',
    ':::',
    '2001:db8:::1',
    'g::1',
  ])('maps %j to one shared key', (value) => {
    expect(clientAddressKey(value)).toBe('unknown');
  });
});

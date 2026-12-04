import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LAN_PORT,
  lanCandidates,
  lanConfig,
  lanIpProblem,
  lanPort,
  parseLanArgs,
  pickLanIp,
  type NetworkInterfaces,
} from './lan-config.mjs';

/**
 * A-211: `pnpm demo:up:lan` exposes the demo on ONE private LAN address of this
 * computer, never on every interface (0.0.0.0) nor on a public address.
 */

const nic = (address: string, internal = false) => ({ address, family: 'IPv4', internal });

/** What os.networkInterfaces() returns on a Windows laptop with WSL and Docker. */
const laptop: NetworkInterfaces = {
  'Wi-Fi': [{ address: 'fe80::1', family: 'IPv6', internal: false }, nic('192.168.1.11')],
  'vEthernet (WSL (Hyper-V firewall))': [nic('172.28.160.1')],
  'Loopback Pseudo-Interface 1': [nic('127.0.0.1', true)],
  'Lokalna veza* 2': [nic('169.254.12.3')],
};

describe('lanConfig: a given address becomes the configuration', () => {
  it('one origin for WEB_ORIGIN, CORS, cookies, CSP and QR URLs', () => {
    expect(lanConfig('192.168.1.11')).toEqual({
      ip: '192.168.1.11',
      port: 8443,
      origin: 'https://192.168.1.11:8443',
      env: {
        TF_LAN_IP: '192.168.1.11',
        TF_LAN_PORT: '8443',
        TF_LAN_ORIGIN: 'https://192.168.1.11:8443',
      },
    });
  });

  it('takes another port', () => {
    expect(lanConfig('10.0.0.5', 9443).origin).toBe('https://10.0.0.5:9443');
    expect(lanPort(undefined)).toBe(DEFAULT_LAN_PORT);
    expect(lanPort('')).toBe(DEFAULT_LAN_PORT);
    expect(lanPort('9443')).toBe(9443);
  });

  it.each(['80', '443', '1023', '65536', 'abc', '84 43'])('refuses port %s', (port) => {
    expect(() => lanPort(port)).toThrow(/1024 to 65535/);
  });

  it.each(['10.0.0.1', '10.255.255.254', '172.16.0.1', '172.31.255.1', '192.168.0.1'])(
    'accepts the private address %s',
    (ip) => {
      expect(lanIpProblem(ip)).toBeUndefined();
    },
  );
});

describe('refused addresses', () => {
  it('0.0.0.0: every interface', () => {
    expect(lanIpProblem('0.0.0.0')).toMatch(/every network interface/);
    expect(() => lanConfig('0.0.0.0')).toThrow(/every network interface/);
    expect(() => pickLanIp(laptop, '0.0.0.0')).toThrow(/every network interface/);
  });

  it.each([
    '8.8.8.8',
    '1.1.1.1',
    '172.15.0.1',
    '172.32.0.1',
    '192.169.1.1',
    '100.64.0.1',
    '0.1.2.3',
  ])('public or not private: %s', (ip) => {
    expect(lanIpProblem(ip)).toMatch(/not a private address/);
    expect(() => lanConfig(ip)).toThrow(/not a private address/);
  });

  it('loopback and link-local', () => {
    expect(lanIpProblem('127.0.0.1')).toMatch(/loopback/);
    expect(lanIpProblem('169.254.1.1')).toMatch(/link-local/);
  });

  it.each(['localhost', '192.168.1', '192.168.1.256', '192.168.01.1', '::1', 'fe80::1', ''])(
    'not an IPv4 address: "%s"',
    (ip) => {
      expect(lanIpProblem(ip)).toMatch(/not an IPv4 address/);
    },
  );
});

describe('finding the address', () => {
  it('the Wi-Fi of a laptop, not WSL, loopback or link-local', () => {
    expect(lanCandidates(laptop)).toEqual([{ name: 'Wi-Fi', address: '192.168.1.11' }]);
    expect(pickLanIp(laptop, undefined)).toBe('192.168.1.11');
  });

  it('a given address wins, and is checked', () => {
    expect(pickLanIp(laptop, '192.168.1.50')).toBe('192.168.1.50');
    expect(() => pickLanIp(laptop, '8.8.8.8')).toThrow(/not a private address/);
  });

  it('asks when there is more than one, and when there is none', () => {
    const two = { ...laptop, Ethernet: [nic('10.0.0.7')] };
    expect(() => pickLanIp(two, undefined)).toThrow(/192\.168\.1\.11[\s\S]*10\.0\.0\.7/);
    expect(() => pickLanIp({ lo: [nic('127.0.0.1', true)] }, undefined)).toThrow(
      /No private IPv4 address/,
    );
  });

  it('numeric family (older Node) counts as IPv4', () => {
    expect(
      lanCandidates({ en0: [{ address: '192.168.5.5', family: 4, internal: false }] }),
    ).toEqual([{ name: 'en0', address: '192.168.5.5' }]);
  });
});

describe('arguments', () => {
  it('up|down|ca, --ip, --port, or the address alone', () => {
    expect(parseLanArgs([])).toEqual({ command: 'up', ip: undefined, port: undefined });
    expect(parseLanArgs(['up', '--ip', '192.168.1.20', '--port', '9443'])).toEqual({
      command: 'up',
      ip: '192.168.1.20',
      port: '9443',
    });
    expect(parseLanArgs(['192.168.1.20'])).toEqual({
      command: 'up',
      ip: '192.168.1.20',
      port: undefined,
    });
    expect(parseLanArgs(['down']).command).toBe('down');
    expect(() => parseLanArgs(['--ip'])).toThrow(/needs a value/);
    expect(() => parseLanArgs(['--host', 'x'])).toThrow(/unknown argument/);
  });
});

describe('docker-compose.demo-lan.yml', () => {
  // Configuration lines only: the comments may name what is refused.
  const overlay = readFileSync(
    new URL('../../docker-compose.demo-lan.yml', import.meta.url),
    'utf8',
  )
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
  const plain = readFileSync(new URL('../../docker-compose.demo.yml', import.meta.url), 'utf8');

  it('publishes ONE port, Caddy on the LAN address only', () => {
    const published = [...overlay.matchAll(/^\s+- '([^']*:\d*[^']*)'$/gm)].map((m) => m[1]);
    expect(published).toEqual([
      '${TF_LAN_IP:?run pnpm demo:up:lan}:${TF_LAN_PORT:?run pnpm demo:up:lan}:${TF_LAN_PORT:?run pnpm demo:up:lan}',
    ]);
    expect(overlay).not.toMatch(/0\.0\.0\.0/);
    // api and web are not published at all in the LAN demo.
    expect(overlay.match(/ports: !reset \[\]/g)).toHaveLength(2);
  });

  it('every LAN value is required (no silent default that could bind everywhere)', () => {
    for (const name of ['TF_LAN_IP', 'TF_LAN_PORT', 'TF_LAN_ORIGIN']) {
      for (const use of overlay.matchAll(new RegExp(`\\$\\{${name}([^}]*)\\}`, 'g'))) {
        expect(use[1], name).toMatch(/^:\?/);
      }
    }
  });

  it('the plain demo stays on localhost only', () => {
    expect(plain).not.toMatch(/TF_LAN/);
    expect(plain).toContain("- '127.0.0.1:3001:3001'");
    expect(plain).toContain("- '127.0.0.1:3000:3000'");
    expect(plain).toContain('NEXT_PUBLIC_API_ORIGIN: http://localhost:3001');
  });

  it('the Caddyfile serves the public root certificate only, never a key', () => {
    const caddyfile = readFileSync(
      new URL('../../infrastructure/demo-lan/Caddyfile', import.meta.url),
      'utf8',
    );
    expect(caddyfile).toContain('rewrite * /root.crt');
    expect(caddyfile).not.toMatch(/\.key/);
    expect(caddyfile).toContain('tls internal');
  });
});

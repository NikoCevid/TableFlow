// A-211: the demo in the local Wi-Fi, for a manual test on a real tablet and phone.
//
//   pnpm demo:up:lan [--ip 192.168.1.20] [--port 8443]   (or start-lan.bat / .command)
//   pnpm demo:down:lan
//   node scripts/demo/lan.mjs ca      (copy the CA certificate out again)
//
// Finds this computer's private LAN address (or takes --ip), refuses 0.0.0.0,
// loopback, link-local and public addresses (lan-config.mjs), and starts the
// demo with docker-compose.demo-lan.yml on top: HTTPS through Caddy on that
// address only. `pnpm demo:up` is not affected. Plain Node.js, no dependencies
// (the terminal QR code is printed only when node_modules is installed).
import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { createRequire } from 'node:module';
import { networkInterfaces } from 'node:os';
import { fileURLToPath } from 'node:url';
import { firewallCommands, lanConfig, lanPort, parseLanArgs, pickLanIp } from './lan-config.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const composeScript = fileURLToPath(new URL('compose.mjs', import.meta.url));
const caDir = fileURLToPath(new URL('../../.demo-lan/', import.meta.url));
const caFile = `${caDir}tableflow-demo-ca.crt`;
const CA_IN_CONTAINER = '/data/caddy/pki/authorities/local/root.crt';

/** @param {string} message */
function fail(message) {
  process.stderr.write(`\n${message}\n`);
  process.exit(1);
}

/**
 * docker compose with the LAN overlay (through compose.mjs: its drive-letter fix, A-198).
 * @param {Record<string, string>} env
 * @param {string[]} args
 * @param {boolean} [quiet]
 */
function compose(env, args, quiet = false) {
  return spawnSync(
    process.execPath,
    [composeScript, '-f', 'docker-compose.demo-lan.yml', ...args],
    {
      cwd: root,
      env: { ...process.env, ...env },
      stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      encoding: 'utf8',
    },
  );
}

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Copies Caddy's public root certificate to .demo-lan/ (it appears once Caddy has issued). */
async function copyCa(env) {
  mkdirSync(caDir, { recursive: true });
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const result = compose(env, ['exec', '-T', 'caddy', 'cat', CA_IN_CONTAINER], true);
    if (result.status === 0 && result.stdout.includes('BEGIN CERTIFICATE')) {
      writeFileSync(caFile, result.stdout);
      return new X509Certificate(result.stdout);
    }
    await sleep(2000);
  }
  return fail('Caddy did not create its CA within 2 minutes. Logs: pnpm demo:logs');
}

/**
 * GET over HTTPS, trusting ONLY the demo CA: proves the certificate is valid for the address.
 * @param {string} url
 * @param {string} ca
 * @returns {Promise<number>}
 */
function get(url, ca) {
  return new Promise((resolve, reject) => {
    const req = request(url, { ca, timeout: 5000 }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function waitForLogin(origin, ca) {
  let last = '';
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const status = await get(`${origin}/login`, ca);
      if (status === 200) return;
      last = `HTTP ${status}`;
    } catch (error) {
      last = /** @type {Error} */ (error).message;
    }
    await sleep(2000);
  }
  fail(
    `${origin}/login did not answer over HTTPS within 2 minutes (${last}). Logs: pnpm demo:logs`,
  );
}

/** @param {string} url */
function terminalQr(url) {
  try {
    const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));
    /** @type {{ toString(text: string, options: object, cb: (e: Error | null, s: string) => void): void }} */
    const qrcode = require('qrcode');
    return new Promise((resolve) => {
      qrcode.toString(
        url,
        { type: 'terminal', small: true, errorCorrectionLevel: 'M' },
        (error, text) => resolve(error === null ? text : ''),
      );
    });
  } catch {
    return Promise.resolve('');
  }
}

/**
 * On Windows: the interface, prefix and network profile of the address
 * (Get-NetIPAddress, Get-NetConnectionProfile), for the firewall rule.
 * @param {string} ip
 * @returns {{ interfaceAlias: string; prefixLength: number; category: string | undefined } | undefined}
 */
function windowsInterface(ip) {
  if (process.platform !== 'win32') return undefined;
  const script =
    `$a = Get-NetIPAddress -IPAddress '${ip}' -AddressFamily IPv4 -ErrorAction Stop; ` +
    '$p = Get-NetConnectionProfile -InterfaceIndex $a.InterfaceIndex -ErrorAction SilentlyContinue; ' +
    '"$($a.InterfaceAlias)|$($a.PrefixLength)|$($p.NetworkCategory)"';
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    {
      encoding: 'utf8',
    },
  );
  const [interfaceAlias, prefix, category] = (result.stdout ?? '').trim().split('|');
  if (result.status !== 0 || !interfaceAlias || !prefix) return undefined;
  return { interfaceAlias, prefixLength: Number(prefix), category: category || undefined };
}

/** @param {ReturnType<typeof lanConfig>} config */
function firewallText(config) {
  const nic = windowsInterface(config.ip);
  if (nic === undefined) {
    return [
      ' 2. Firewall: allow inbound TCP ' +
        String(config.port) +
        ' on ' +
        config.ip +
        ' from its own subnet only (docs/PILOT.md).',
    ];
  }
  const fw = firewallCommands({ ip: config.ip, port: config.port, ...nic });
  return [
    ` 2. Windows firewall (PowerShell as administrator). Interface "${nic.interfaceAlias}", ` +
      (nic.category === undefined
        ? 'no network profile: Windows applies Public'
        : `profile ${nic.category}`) +
      ', this address and its subnet only:',
    `      ${fw.add}`,
    `      ${fw.check}`,
    '    and after the test:',
    `      ${fw.remove}`,
  ];
}

/** @param {ReturnType<typeof lanConfig>} config @param {X509Certificate} cert */
async function printInfo(config, cert) {
  const { origin, ip, port } = config;
  const info = readFileSync(new URL('demo-info.txt', import.meta.url), 'utf8')
    .replaceAll('http://localhost:3000', origin)
    .split('\n')
    .filter((line) => !line.startsWith('Open it at localhost') && !line.startsWith('Stop:'))
    .join('\n')
    .trimEnd();
  const tableOne = /Stol 1: (\S+)/.exec(info)?.[1];
  const qr = tableOne === undefined ? '' : await terminalQr(tableOne);
  process.stdout.write(
    [
      '',
      '================================================================',
      ` TableFlow LAN demo: ${origin}`,
      ` LAN address of this computer: ${ip} (port ${port}, HTTPS only)`,
      '================================================================',
      '',
      ' 1. Install the demo CA on the tablet and the phone (docs/PILOT.md,',
      '    "Test u lokalnoj mreži"). Download it on the device from:',
      `      ${origin}/tableflow-demo-ca.crt`,
      `    or copy the file: ${caFile}`,
      `    SHA-256: ${cert.fingerprint256}`,
      `    Valid until: ${cert.validTo}`,
      '',
      ...firewallText(config),
      '',
      info,
      '',
      qr === '' ? '' : ` Stol 1 (scan with the phone's camera):\n${qr}`,
      ' Stop: pnpm demo:down:lan (or scripts/demo/stop-lan by double-click)',
      '',
    ].join('\n'),
  );
}

async function main() {
  const args = parseLanArgs(process.argv.slice(2));
  if (args.command === 'down') {
    // Interpolation needs values even to stop; nothing is bound by `down`.
    let env;
    try {
      env = lanConfig(pickLanIp(networkInterfaces(), args.ip), lanPort(args.port)).env;
    } catch {
      env = lanConfig('10.0.0.1').env;
    }
    const result = compose(env, ['down']);
    process.exit(result.status ?? 1);
  }

  const ip = pickLanIp(networkInterfaces(), args.ip);
  const config = lanConfig(ip, lanPort(args.port));
  process.stdout.write(`LAN address: ${config.ip}\nOrigin:      ${config.origin}\n`);

  if (args.command === 'up') {
    process.stdout.write(
      'Starting the LAN demo (the web app is built for this address: several minutes the first time)...\n',
    );
    const result = compose(config.env, ['up', '-d', '--build', '--wait']);
    if (result.status !== 0) fail('The LAN demo did not start. Logs: pnpm demo:logs');
  }

  const cert = await copyCa(config.env);
  await waitForLogin(config.origin, readFileSync(caFile, 'utf8'));
  await printInfo(config, cert);
}

main().catch((/** @type {Error} */ error) => fail(error.message));

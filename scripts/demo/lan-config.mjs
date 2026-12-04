// A-211: the pure part of `pnpm demo:up:lan` (scripts/demo/lan.mjs), tested by
// lan-config.test.ts. Plain JavaScript without dependencies, so that the
// double-click scripts need nothing but Node.js.
//
// The LAN demo is reachable at ONE address of this computer in the local
// network: a private IPv4 address (RFC 1918). Never 0.0.0.0 (every interface,
// including a public one), never a loopback, link-local or public address.

export const DEFAULT_LAN_PORT = 8443;

/** Names of virtual adapters that are never the Wi-Fi a tablet can reach. */
const VIRTUAL_ADAPTER =
  /vEthernet|WSL|Hyper-V|Docker|VirtualBox|VMware|vboxnet|vmnet|docker|br-|veth|utun|tailscale|zerotier/i;

/** @param {string} ip @returns {number[] | undefined} */
function octets(ip) {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return undefined;
  const parts = ip.split('.').map(Number);
  if (parts.some((part) => part > 255)) return undefined;
  if (ip.split('.').some((part) => part.length > 1 && part.startsWith('0'))) return undefined;
  return parts;
}

/**
 * Why an address may not be used for the LAN demo, or undefined when it may.
 * @param {string} ip
 * @returns {string | undefined}
 */
export function lanIpProblem(ip) {
  const parts = octets(ip);
  if (parts === undefined) return `"${ip}" is not an IPv4 address such as 192.168.1.20`;
  const [a = 0, b = 0] = parts;
  if (parts.every((part) => part === 0)) {
    return '0.0.0.0 would expose the demo on every network interface; give the Wi-Fi address';
  }
  if (a === 127) return `${ip} is a loopback address: no tablet can reach it`;
  if (a === 169 && b === 254)
    return `${ip} is link-local (no DHCP lease): connect to the Wi-Fi first`;
  const isPrivate = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  if (!isPrivate) {
    return `${ip} is not a private address (10.x, 172.16-31.x, 192.168.x): the demo is never exposed outside the local network`;
  }
  return undefined;
}

/**
 * The private IPv4 addresses of this computer's real adapters.
 * @param {Record<string, readonly { address: string; family: string | number; internal: boolean }[] | undefined>} interfaces
 *   the shape of `os.networkInterfaces()`
 * @returns {{ name: string; address: string }[]}
 */
export function lanCandidates(interfaces) {
  /** @type {{ name: string; address: string }[]} */
  const found = [];
  for (const [name, addresses] of Object.entries(interfaces)) {
    if (VIRTUAL_ADAPTER.test(name)) continue;
    for (const entry of addresses ?? []) {
      const v4 = entry.family === 'IPv4' || entry.family === 4;
      if (v4 && !entry.internal && lanIpProblem(entry.address) === undefined) {
        found.push({ name, address: entry.address });
      }
    }
  }
  return found;
}

/**
 * The address to use: the one given (validated), else the only candidate.
 * Throws with a message for the person at the keyboard otherwise.
 * @param {Parameters<typeof lanCandidates>[0]} interfaces
 * @param {string | undefined} given
 * @returns {string}
 */
export function pickLanIp(interfaces, given) {
  if (given !== undefined) {
    const problem = lanIpProblem(given);
    if (problem !== undefined) throw new Error(problem);
    return given;
  }
  const candidates = lanCandidates(interfaces);
  if (candidates.length === 1 && candidates[0] !== undefined) return candidates[0].address;
  if (candidates.length === 0) {
    throw new Error(
      'No private IPv4 address found. Connect to the Wi-Fi, or give it: pnpm demo:up:lan --ip 192.168.1.20',
    );
  }
  const list = candidates.map((c) => `  ${c.address}  (${c.name})`).join('\n');
  throw new Error(
    `More than one private IPv4 address; choose the Wi-Fi one:\n${list}\n  pnpm demo:up:lan --ip <address>`,
  );
}

/**
 * @param {string | number | undefined} value
 * @returns {number}
 */
export function lanPort(value) {
  if (value === undefined || value === '') return DEFAULT_LAN_PORT;
  const port = typeof value === 'number' ? value : /^\d{1,5}$/.test(value) ? Number(value) : NaN;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`port "${value}" must be a number from 1024 to 65535`);
  }
  return port;
}

/**
 * Everything the LAN overlay (docker-compose.demo-lan.yml) needs. The origin is
 * WEB_ORIGIN of the api and NEXT_PUBLIC_API_ORIGIN of the web build: one
 * origin, because Caddy sends /api/* to the api and the rest to the web app.
 * @param {string} ip
 * @param {number} [port]
 */
export function lanConfig(ip, port = DEFAULT_LAN_PORT) {
  const problem = lanIpProblem(ip);
  if (problem !== undefined) throw new Error(problem);
  const checkedPort = lanPort(port);
  const origin = `https://${ip}:${checkedPort}`;
  return {
    ip,
    port: checkedPort,
    origin,
    env: {
      TF_LAN_IP: ip,
      TF_LAN_PORT: String(checkedPort),
      TF_LAN_ORIGIN: origin,
    },
  };
}

/**
 * Parses `up|down|ca [--ip <address>] [--port <port>]`.
 * @param {readonly string[]} argv
 * @returns {{ command: string; ip: string | undefined; port: string | undefined }}
 */
export function parseLanArgs(argv) {
  /** @type {{ command: string; ip: string | undefined; port: string | undefined }} */
  const result = { command: 'up', ip: undefined, port: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--ip' || arg === '--port') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      if (arg === '--ip') result.ip = value;
      else result.port = value;
      i += 1;
    } else if (arg === 'up' || arg === 'down' || arg === 'ca') {
      result.command = arg;
    } else if (arg !== undefined && /^\d{1,3}(\.\d{1,3}){3}$/.test(arg)) {
      result.ip = arg;
    } else {
      throw new Error(
        `unknown argument "${arg}" (use: up|down|ca [--ip <address>] [--port <port>])`,
      );
    }
  }
  return result;
}

/**
 * The network of an address: `192.168.137.1` with prefix 24 is `192.168.137.0/24`.
 * @param {string} ip
 * @param {number} prefixLength
 * @returns {string}
 */
export function ipv4Subnet(ip, prefixLength) {
  const parts = octets(ip);
  if (parts === undefined) throw new Error(`"${ip}" is not an IPv4 address`);
  if (!Number.isInteger(prefixLength) || prefixLength < 8 || prefixLength > 30) {
    throw new Error(`prefix length ${String(prefixLength)} must be from 8 to 30`);
  }
  const value = parts.reduce((acc, part) => acc * 256 + part, 0);
  const size = 2 ** (32 - prefixLength);
  const network = Math.floor(value / size) * size;
  const bytes = [24, 16, 8, 0].map((shift) => Math.floor(network / 2 ** shift) % 256);
  return `${bytes.join('.')}/${String(prefixLength)}`;
}

/**
 * Windows firewall commands for the LAN demo: inbound TCP on the demo port,
 * on this address and interface only, from its own subnet only, for the
 * profile Windows really applies to that interface. An interface without a
 * network profile (the Mobile hotspot's Wi-Fi Direct adapter) gets the Public
 * profile. Never every profile, never every address.
 * @param {{ ip: string; port: number; interfaceAlias: string; prefixLength: number; category: string | undefined }} options
 *   category: NetworkCategory from Get-NetConnectionProfile (Private, Public,
 *   DomainAuthenticated), or undefined when the interface has none
 */
export function firewallCommands(options) {
  const { ip, port, interfaceAlias, prefixLength, category } = options;
  const problem = lanIpProblem(ip);
  if (problem !== undefined) throw new Error(problem);
  const profile =
    category === 'Private' ? 'Private' : category === 'DomainAuthenticated' ? 'Domain' : 'Public';
  const name = `TableFlow demo LAN ${ip}`;
  const quoted = (value) => `"${value.replaceAll('"', '')}"`;
  return {
    name,
    profile,
    add:
      `New-NetFirewallRule -DisplayName ${quoted(name)} -Direction Inbound -Action Allow ` +
      `-Protocol TCP -LocalPort ${String(lanPort(port))} -LocalAddress ${ip} ` +
      `-RemoteAddress ${ipv4Subnet(ip, prefixLength)} -InterfaceAlias ${quoted(interfaceAlias)} ` +
      `-Profile ${profile}`,
    check: `Get-NetFirewallRule -DisplayName ${quoted(name)} | Format-List DisplayName, Enabled, Profile, Direction, Action`,
    remove: `Remove-NetFirewallRule -DisplayName ${quoted(name)}`,
  };
}

// Types of lan-config.mjs (plain JavaScript, so the double-click scripts need
// only Node.js), for lan-config.test.ts.

export declare const DEFAULT_LAN_PORT: number;

export interface NetworkAddress {
  readonly address: string;
  readonly family: string | number;
  readonly internal: boolean;
}

export type NetworkInterfaces = Record<string, readonly NetworkAddress[] | undefined>;

export declare function lanIpProblem(ip: string): string | undefined;

export declare function lanCandidates(
  interfaces: NetworkInterfaces,
): { name: string; address: string }[];

export declare function pickLanIp(interfaces: NetworkInterfaces, given: string | undefined): string;

export declare function lanPort(value: string | number | undefined): number;

export declare function lanConfig(
  ip: string,
  port?: number,
): {
  ip: string;
  port: number;
  origin: string;
  env: { TF_LAN_IP: string; TF_LAN_PORT: string; TF_LAN_ORIGIN: string };
};

export declare function parseLanArgs(argv: readonly string[]): {
  command: string;
  ip: string | undefined;
  port: string | undefined;
};

export declare function ipv4Subnet(ip: string, prefixLength: number): string;

export declare function firewallCommands(options: {
  ip: string;
  port: number;
  interfaceAlias: string;
  prefixLength: number;
  category: string | undefined;
}): { name: string; profile: string; add: string; check: string; remove: string };

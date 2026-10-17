import { readFileSync } from 'node:fs';

/** What prepare.ts learned from the seed (development-only, public values). */
export interface SeedState {
  readonly password: string;
  readonly owner: string;
  readonly manager: string;
  readonly platformAdmin: string;
  readonly waiter: string;
  readonly tokens: readonly { readonly table: string; readonly token: string }[];
}

export const STATE_FILE = new URL('./.state/seed.json', import.meta.url);

export function seedState(): SeedState {
  return JSON.parse(readFileSync(STATE_FILE, 'utf8')) as SeedState;
}

// Prints the demo users and QR links at the end of `pnpm demo:up`
// (the double-click scripts print the same file).
import { readFileSync } from 'node:fs';

process.stdout.write(readFileSync(new URL('demo-info.txt', import.meta.url), 'utf8'));

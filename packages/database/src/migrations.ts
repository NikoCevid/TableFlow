import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../prisma/migrations', import.meta.url));

export interface MigrationFile {
  readonly name: string;
  readonly sql: string;
}

/** Reads every Prisma migration in order (directory names start with a timestamp). */
export function readMigrations(directory: string = MIGRATIONS_DIR): MigrationFile[] {
  return readdirSync(directory)
    .filter((entry) => statSync(join(directory, entry)).isDirectory())
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(directory, name, 'migration.sql'), 'utf8') }));
}

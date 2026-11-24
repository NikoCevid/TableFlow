/**
 * Scans of the browser bundle (`.next/static`) for server secrets (A-152),
 * used by scripts/check-bundle.ts. Pure: the script reads the files.
 *
 * Findings carry the variable or pattern NAME and the file, never a value.
 */

export interface BundleFile {
  /** Path relative to the scanned directory. */
  readonly path: string;
  readonly content: string;
}

/** Server-side variables whose values must never reach the browser. */
export const SECRET_NAMES = [
  'DATABASE_URL',
  'DATABASE_MIGRATION_URL',
  'WORKER_DATABASE_URL',
  'REDIS_URL',
  'IP_HASH_SECRET',
  'IDEMPOTENCY_HASH_SECRET',
  'MFA_ENCRYPTION_KEY',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
] as const;

/** Values shorter than this are too common to look for. */
export const MIN_SECRET_LENGTH = 8;

export interface Secret {
  readonly name: string;
  readonly value: string;
}

/** The secrets of an environment that are long enough to look for. */
export function secretsOf(env: Readonly<Record<string, string | undefined>>): Secret[] {
  return SECRET_NAMES.flatMap((name) => {
    const value = env[name];
    return value !== undefined && value.length >= MIN_SECRET_LENGTH ? [{ name, value }] : [];
  });
}

/** Default mode (CI): the known values of the build environment's secrets. */
export function findSecretValues(
  files: readonly BundleFile[],
  secrets: readonly Secret[],
): string[] {
  return files.flatMap((file) =>
    secrets
      .filter((secret) => file.content.includes(secret.value))
      .map((secret) => `${secret.name} in ${file.path}`),
  );
}

/**
 * Image mode (container build, A-177): an image build has no secret values to
 * look for, so the bundle is searched for what a secret looks like instead.
 */
export const SECRET_PATTERNS: readonly { readonly name: string; readonly pattern: RegExp }[] = [
  { name: 'postgresql://', pattern: /postgresql:\/\//i },
  { name: 'postgres://', pattern: /postgres:\/\//i },
  { name: 'redis://', pattern: /redis:\/\//i },
  { name: 'rediss://', pattern: /rediss:\/\//i },
  { name: '-----BEGIN (private key)', pattern: /-----BEGIN/ },
  ...SECRET_NAMES.map((name) => ({ name: `${name}=`, pattern: new RegExp(`\\b${name}\\s*=`) })),
];

export function findSecretPatterns(files: readonly BundleFile[]): string[] {
  return files.flatMap((file) =>
    SECRET_PATTERNS.filter(({ pattern }) => pattern.test(file.content)).map(
      ({ name }) => `${name} in ${file.path}`,
    ),
  );
}

import { EnvValidationError, loadLegalEnv } from '@tableflow/config';

/** Stops the server with the names of the wrong settings, never their values. */
export function requireSettings(): void {
  try {
    loadLegalEnv(process.env);
  } catch (error) {
    if (!(error instanceof EnvValidationError)) throw error;
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}

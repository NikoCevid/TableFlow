/**
 * The connection URL for Prisma's schema engine (`prisma migrate deploy`).
 *
 * The application connects with node-postgres, whose `sslmode=require |
 * verify-ca | verify-full` all verify the server (A-163), and `sslrootcert`
 * names a CA file. The schema engine speaks a different dialect: it knows
 * `sslmode=disable|prefer|require` and, by its documentation, does not
 * verify the certificate unless `sslaccept=strict`; its CA file parameter is
 * `sslcert`. This translation keeps the migration connection as strict as
 * the application's. (Verified only by reading Prisma's documentation:
 * the sandbox cannot run the schema engine; see DEPLOYMENT.md.)
 */
export function prismaEngineUrl(url: string): string {
  const parsed = new URL(url);
  const mode = parsed.searchParams.get('sslmode');
  if (mode === 'require' || mode === 'verify-ca' || mode === 'verify-full') {
    parsed.searchParams.set('sslmode', 'require');
    parsed.searchParams.set('sslaccept', 'strict');
    const rootCert = parsed.searchParams.get('sslrootcert');
    if (rootCert !== null) {
      parsed.searchParams.delete('sslrootcert');
      parsed.searchParams.set('sslcert', rootCert);
    }
  }
  return parsed.toString();
}

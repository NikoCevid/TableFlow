import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from './generated/prisma/client.ts';

export interface PrismaClientOptions {
  /** PostgreSQL connection string. At runtime this is the RLS-restricted role. */
  readonly connectionString: string;
  /** Maximum pool size. */
  readonly maxConnections?: number;
}

/**
 * Creates a Prisma client on the `pg` driver adapter.
 *
 * Do not call model methods on the returned client directly from domain code:
 * outside a tenant context the runtime role sees nothing (fail closed). Use
 * withTenantContext() (the API wraps it as `Db.run`).
 */
export function createPrismaClient(options: PrismaClientOptions): PrismaClient {
  const adapter = new PrismaPg({
    connectionString: options.connectionString,
    ...(options.maxConnections === undefined ? {} : { max: options.maxConnections }),
  });
  return new PrismaClient({ adapter });
}

export type TransactionClient = Prisma.TransactionClient;
export { Prisma, PrismaClient };

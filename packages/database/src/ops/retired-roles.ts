import type pg from 'pg';

/** The migration that removes MANAGER and KITCHEN (A-213). */
export const TWO_ROLES_MIGRATION = '20261207120000_two_roles';

/** Where retired roles may be changed without asking anyone: data that is not real. */
const DISPOSABLE_ENVIRONMENTS: readonly string[] = ['development', 'test'];

export interface RetiredRoles {
  readonly members: number;
  readonly invitations: number;
  /** Whether they were turned into WAITER (development, test and the demo only). */
  readonly converted: boolean;
}

/**
 * A-213, before the migration `20261207120000_two_roles`: members and
 * invitations that still have MANAGER or KITCHEN.
 *
 * - In development, test and the demo (APP_ENV development or test) they become
 *   WAITER, in one transaction, and the counts are returned to be printed.
 * - Anywhere else nothing is changed: the migration itself refuses with a clear
 *   message, and the operator decides (A-213).
 *
 * Once the migration has run, the type has no such values and this does
 * nothing. Safe to run any number of times, and on a database without tables.
 */
export async function convertRetiredRoles(
  client: pg.Client | pg.PoolClient,
  appEnv: string,
): Promise<RetiredRoles> {
  const none = { members: 0, invitations: 0, converted: false };
  const retired = await client.query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
       WHERE t.typname = 'member_role' AND e.enumlabel IN ('MANAGER', 'KITCHEN')
     ) AND to_regclass('public.venue_members') IS NOT NULL
       AND to_regclass('public.venue_invitations') IS NOT NULL AS present`,
  );
  if (retired.rows[0]?.present !== true) return none;

  const count = async (table: 'venue_members' | 'venue_invitations') =>
    Number(
      (
        await client.query<{ n: string }>(
          `SELECT count(*) AS n FROM ${table} WHERE role::text IN ('MANAGER', 'KITCHEN')`,
        )
      ).rows[0]?.n ?? 0,
    );
  const members = await count('venue_members');
  const invitations = await count('venue_invitations');
  if (members === 0 && invitations === 0) return none;
  if (!DISPOSABLE_ENVIRONMENTS.includes(appEnv)) return { members, invitations, converted: false };

  await client.query('BEGIN');
  try {
    await client.query(
      `UPDATE venue_members SET role = 'WAITER' WHERE role::text IN ('MANAGER', 'KITCHEN')`,
    );
    await client.query(
      `UPDATE venue_invitations SET role = 'WAITER' WHERE role::text IN ('MANAGER', 'KITCHEN')`,
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
  return { members, invitations, converted: true };
}

/** The line printed for an operator (no names, no addresses: counts only). */
export function describeRetiredRoles(result: RetiredRoles, appEnv: string): string | null {
  if (result.members === 0 && result.invitations === 0) return null;
  return result.converted
    ? `A-213: ${String(result.members)} member(s) and ${String(result.invitations)} invitation(s) with the role MANAGER or KITCHEN are now WAITER (APP_ENV ${appEnv}).`
    : `A-213: ${String(result.members)} member(s) and ${String(result.invitations)} invitation(s) still have the role MANAGER or KITCHEN; APP_ENV ${appEnv} does not change them. The migration ${TWO_ROLES_MIGRATION} will refuse until they are OWNER or WAITER (docs/DECISIONS.md, A-213).`;
}

import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import type pg from 'pg';

/**
 * Creates the three TableFlow roles in a database that is NOT ours alone
 * (A-217): Supabase gives a project one database, `postgres`, whose `public`
 * schema belongs to the provider's administrator, not to us. (On a server we
 * own, infrastructure/postgres/init/01-roles.sh creates roles AND database.)
 *
 * Runs as the provider's administrator (`postgres` on Supabase), which is not
 * a superuser: CREATEROLE is all it needs. Idempotent; a second run also sets
 * the passwords again, which is how they are rotated, and how the roles are
 * repaired after the provider restored a backup (a backup does not carry the
 * passwords of custom roles).
 *
 * What it arranges that a migration cannot:
 *  - `tableflow` may create tables in `public` and may pass USAGE on to the
 *    runtime roles. Without the GRANT OPTION the migrations' own
 *    `GRANT USAGE ON SCHEMA public` would only warn and do nothing.
 *  - the provider's web roles (`anon`, `authenticated`, `service_role`) lose
 *    the schema: the Data API must be off, and this holds even if somebody
 *    turns it on.
 *
 * The passwords are sent as SCRAM-SHA-256 verifiers, never in clear: Supabase
 * logs every DDL statement (`log_statement = ddl`), and `CREATE ROLE ...
 * PASSWORD '...'` is one.
 */

export const TABLEFLOW_ROLES = ['tableflow', 'tableflow_app', 'tableflow_worker'] as const;
export type TableflowRole = (typeof TABLEFLOW_ROLES)[number];

/** Roles of Supabase's own HTTP API. They are only touched where they exist. */
const WEB_API_ROLES = ['anon', 'authenticated', 'service_role'] as const;

const MIN_PASSWORD_LENGTH = 24;

const ROLE_ATTRIBUTES: Readonly<Record<TableflowRole, string>> = {
  tableflow: 'LOGIN NOCREATEROLE NOCREATEDB',
  tableflow_app: 'LOGIN NOCREATEROLE NOCREATEDB NOINHERIT',
  tableflow_worker: 'LOGIN NOCREATEROLE NOCREATEDB NOINHERIT',
};

export interface RoleCredentials {
  readonly role: TableflowRole;
  readonly password: string;
}

/**
 * The role and password a connection URL logs in with. Through a connection
 * pooler (Supavisor) the user name carries the project after a dot:
 * `tableflow_app.abcdefghijklmnop` is the database role `tableflow_app`.
 */
export function credentialsOf(url: string, expected: TableflowRole): RoleCredentials {
  const parsed = new URL(url);
  const role = decodeURIComponent(parsed.username).split('.')[0];
  if (role !== expected) throw new Error(`the URL must log in as ${expected}`);
  const password = decodeURIComponent(parsed.password);
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(
      `the password of ${expected} must be generated and at least ${String(MIN_PASSWORD_LENGTH)} characters long`,
    );
  }
  return { role: expected, password };
}

/**
 * What PostgreSQL stores for a password (`pg_authid.rolpassword`), computed
 * here so that the server, and its log, never see the password. Passwords are
 * generated ASCII, for which SASLprep changes nothing; anything else is refused.
 */
export function scramVerifier(password: string, salt: Buffer = randomBytes(16)): string {
  if (!/^[\x21-\x7e]+$/.test(password)) {
    throw new Error('a role password must be printable ASCII without spaces');
  }
  const iterations = 4096;
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const hmac = (text: string) => createHmac('sha256', salted).update(text).digest();
  const storedKey = createHash('sha256').update(hmac('Client Key')).digest('base64');
  const serverKey = hmac('Server Key').toString('base64');
  return `SCRAM-SHA-256$${String(iterations)}:${salt.toString('base64')}$${storedKey}:${serverKey}`;
}

export interface ProvisionReport {
  readonly created: readonly TableflowRole[];
  readonly updated: readonly TableflowRole[];
  readonly webApiRolesLockedOut: readonly string[];
}

export async function provisionRoles(
  admin: Pick<pg.ClientBase, 'query'>,
  credentials: readonly RoleCredentials[],
): Promise<ProvisionReport> {
  const passwords = new Map(credentials.map((entry) => [entry.role, entry.password]));
  for (const role of TABLEFLOW_ROLES) {
    if (!passwords.has(role)) throw new Error(`no password for ${role}`);
  }
  if (new Set(passwords.values()).size !== TABLEFLOW_ROLES.length) {
    throw new Error('the three roles must have three different passwords');
  }

  const existing = await admin.query<{
    rolname: string;
    rolsuper: boolean;
    rolbypassrls: boolean;
  }>(`SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = ANY($1::text[])`, [
    [...TABLEFLOW_ROLES, ...WEB_API_ROLES],
  ]);
  const found = new Map(existing.rows.map((row) => [row.rolname, row]));
  for (const role of TABLEFLOW_ROLES) {
    const row = found.get(role);
    if (row !== undefined && (row.rolsuper || row.rolbypassrls)) {
      throw new Error(`role ${role} has SUPERUSER or BYPASSRLS: drop it or remove the attribute`);
    }
  }

  const created: TableflowRole[] = [];
  const updated: TableflowRole[] = [];
  await admin.query('BEGIN');
  try {
    for (const role of TABLEFLOW_ROLES) {
      const isNew = !found.has(role);
      // Role names and attributes are constants of this file; a verifier holds
      // only base64, digits, `$`, `:` and `-`, so it cannot end the literal.
      const verifier = scramVerifier(passwords.get(role) ?? '');
      await admin.query(
        `${isNew ? 'CREATE' : 'ALTER'} ROLE ${role} ${ROLE_ATTRIBUTES[role]} PASSWORD '${verifier}'`,
      );
      (isNew ? created : updated).push(role);
    }
    await admin.query(`GRANT USAGE, CREATE ON SCHEMA public TO tableflow WITH GRANT OPTION`);
    await admin.query(`GRANT USAGE ON SCHEMA public TO tableflow_app, tableflow_worker`);
    await admin.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
    const webApi = WEB_API_ROLES.filter((role) => found.has(role));
    if (webApi.length > 0) {
      // USAGE is also held by PUBLIC: without it nobody but the named roles gets in.
      await admin.query(`REVOKE USAGE ON SCHEMA public FROM PUBLIC`);
      await admin.query(`REVOKE ALL ON SCHEMA public FROM ${webApi.join(', ')}`);
    }
    const granted = await admin.query<{ ok: boolean }>(
      `SELECT has_schema_privilege('tableflow', 'public', 'CREATE WITH GRANT OPTION')
          AND has_schema_privilege('tableflow_app', 'public', 'USAGE')
          AND has_schema_privilege('tableflow_worker', 'public', 'USAGE')
          AND NOT has_schema_privilege('tableflow_app', 'public', 'CREATE')
          AND NOT has_schema_privilege('tableflow_worker', 'public', 'CREATE') AS ok`,
    );
    // GRANT by somebody without the right to it only warns: check the result.
    if (granted.rows[0]?.ok !== true) {
      throw new Error(
        'the grants on schema public did not take effect: run this as the administrator',
      );
    }
    for (const role of webApi) {
      const still = await admin.query<{ usage: boolean }>(
        `SELECT has_schema_privilege($1, 'public', 'USAGE') AS usage`,
        [role],
      );
      if (still.rows[0]?.usage !== false) {
        throw new Error(`role ${role} can still reach schema public`);
      }
    }
    await admin.query('COMMIT');
    return { created, updated, webApiRolesLockedOut: webApi };
  } catch (error) {
    await admin.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

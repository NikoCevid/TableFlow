import { uuidv7 } from '@tableflow/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readMigrations } from '../src/migrations.ts';
import {
  TWO_ROLES_MIGRATION,
  convertRetiredRoles,
  describeRetiredRoles,
} from '../src/ops/retired-roles.ts';
import { type TestDatabase, createTestDatabase } from '../src/testing/index.ts';

/**
 * A-213: the migration that leaves two roles, OWNER and WAITER. It refuses
 * while MANAGER or KITCHEN is still in use; `convertRetiredRoles` (run by
 * `pnpm db:migrate`, the offline runner and `ops migrate`) turns them into
 * WAITER in development and test only, and counts them.
 */

const BEFORE = '20261206120000_table_finished';

let db: TestDatabase;
let venueId: string;
let ownerId = '';

beforeAll(async () => {
  db = await createTestDatabase('two_roles_migration', { upTo: BEFORE });
  venueId = uuidv7();
  await db.owner.query(
    `INSERT INTO venues (id, name, guest_session_idle_minutes) VALUES ($1, 'Kafić', 30)`,
    [venueId],
  );
  for (const role of ['OWNER', 'MANAGER', 'WAITER', 'KITCHEN', 'KITCHEN']) {
    const userId = uuidv7();
    if (role === 'OWNER') ownerId = userId;
    await db.owner.query(`INSERT INTO users (id, email, name) VALUES ($1, $2, 'X')`, [
      userId,
      `${role.toLowerCase()}-${userId}@example.test`,
    ]);
    await db.owner.query(
      `INSERT INTO venue_members (id, venue_id, user_id, role) VALUES ($1, $2, $3, $4)`,
      [uuidv7(), venueId, userId, role],
    );
  }
  await db.owner.query(
    `INSERT INTO venue_invitations (id, venue_id, email, role, token_hash, invited_by_user_id, expires_at)
     VALUES ($1, $2, 'pozvan@example.test', 'MANAGER', $3, $4, now() + interval '1 day')`,
    [uuidv7(), venueId, 'a'.repeat(64), ownerId],
  );
}, 120_000);

afterAll(async () => {
  await db.drop();
});

const migration = () => {
  const found = readMigrations().find((candidate) => candidate.name === TWO_ROLES_MIGRATION);
  if (found === undefined) throw new Error('no migration');
  return found.sql;
};

async function apply(): Promise<void> {
  const client = await db.owner.connect();
  try {
    await client.query('BEGIN');
    try {
      await client.query(migration());
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  } finally {
    client.release();
  }
}

const roles = async () =>
  (
    await db.owner.query<{ role: string; n: string }>(
      `SELECT role::text, count(*) AS n FROM venue_members GROUP BY 1 ORDER BY 1`,
    )
  ).rows.map((row) => `${row.role} ${row.n}`);

describe(TWO_ROLES_MIGRATION, () => {
  it('refuses while a member or an invitation is MANAGER or KITCHEN, and says what to do', async () => {
    await expect(apply()).rejects.toThrow(
      /A-213: 3 member\(s\) and 1 invitation\(s\) still have the role MANAGER or KITCHEN/,
    );
    expect(await roles()).toEqual(['KITCHEN 2', 'MANAGER 1', 'OWNER 1', 'WAITER 1']);
  });

  it('outside development and test nothing is changed: the operator decides', async () => {
    const client = await db.owner.connect();
    try {
      for (const appEnv of ['staging', 'production']) {
        const result = await convertRetiredRoles(client, appEnv);
        expect(result).toEqual({ members: 3, invitations: 1, converted: false });
        expect(describeRetiredRoles(result, appEnv)).toMatch(/will refuse/);
      }
    } finally {
      client.release();
    }
    expect(await roles()).toEqual(['KITCHEN 2', 'MANAGER 1', 'OWNER 1', 'WAITER 1']);
  });

  it('in development and test they become WAITER and are counted; then the migration runs', async () => {
    const client = await db.owner.connect();
    try {
      const result = await convertRetiredRoles(client, 'development');
      expect(result).toEqual({ members: 3, invitations: 1, converted: true });
      expect(describeRetiredRoles(result, 'development')).toBe(
        'A-213: 3 member(s) and 1 invitation(s) with the role MANAGER or KITCHEN are now WAITER (APP_ENV development).',
      );
      // A second run finds nothing.
      expect(await convertRetiredRoles(client, 'development')).toEqual({
        members: 0,
        invitations: 0,
        converted: false,
      });
    } finally {
      client.release();
    }
    await apply();
    expect(await roles()).toEqual(['OWNER 1', 'WAITER 4']);
    const labels = await db.owner.query<{ label: string }>(
      `SELECT e.enumlabel AS label FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
        WHERE t.typname = 'member_role' ORDER BY e.enumsortorder`,
    );
    expect(labels.rows.map((row) => row.label)).toEqual(['OWNER', 'WAITER']);
    // After the migration there is nothing left to convert.
    const after = await db.owner.connect();
    try {
      expect((await convertRetiredRoles(after, 'development')).converted).toBe(false);
    } finally {
      after.release();
    }
  });

  it('the database refuses MANAGER and KITCHEN from now on', async () => {
    await expect(
      db.owner.query(`UPDATE venue_members SET role = 'MANAGER' WHERE venue_id = $1`, [venueId]),
    ).rejects.toThrow(/invalid input value for enum member_role/);
  });

  it('a venue on the old default of 30 minutes without activity now has 10; new venues too', async () => {
    const idle = await db.owner.query<{ m: number }>(
      `SELECT guest_session_idle_minutes AS m FROM venues WHERE id = $1`,
      [venueId],
    );
    expect(idle.rows[0]?.m).toBe(10);
    const fresh = uuidv7();
    await db.owner.query(`INSERT INTO venues (id, name) VALUES ($1, 'Novi')`, [fresh]);
    const created = await db.owner.query<{ m: number }>(
      `SELECT guest_session_idle_minutes AS m FROM venues WHERE id = $1`,
      [fresh],
    );
    expect(created.rows[0]?.m).toBe(10);
  });

  it('resolve_invitation still answers, with the new type, to the runtime role only', async () => {
    const grants = await db.owner.query<{ grantee: string }>(
      `SELECT grantee FROM information_schema.routine_privileges
        WHERE routine_name = 'resolve_invitation' AND grantee <> 'tableflow'`,
    );
    expect(grants.rows.map((row) => row.grantee)).toEqual(['tableflow_app']);
    const row = await db.owner.query<{ role: string }>(
      `SELECT role::text FROM resolve_invitation($1)`,
      ['a'.repeat(64)],
    );
    expect(row.rows[0]?.role).toBe('WAITER');
  });
});

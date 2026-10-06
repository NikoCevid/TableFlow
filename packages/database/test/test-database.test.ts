import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { createTestDatabase } from '../src/testing/index.ts';

/**
 * The test infrastructure itself. A flaky teardown makes every suite
 * untrustworthy, so its one known race is pinned here.
 */
describe('createTestDatabase', () => {
  it('drops the database even while a runtime-role session is still on its way out', async () => {
    const db = await createTestDatabase('teardown_race');
    // A connection of the RUNTIME role that outlives the pools by a moment,
    // like a backend that has not yet noticed its client is gone. The owner
    // role may not terminate it, so a forced drop would be refused.
    const straggler = new pg.Client({ connectionString: db.appUrl });
    await straggler.connect();
    const leaving = new Promise<void>((resolve) => {
      setTimeout(() => {
        void straggler.end().then(resolve);
      }, 400);
    });

    await expect(db.drop()).resolves.toBeUndefined();
    await leaving;

    const admin = new pg.Client({ connectionString: db.ownerUrl.replace(/\/[^/]+$/, '/postgres') });
    await admin.connect();
    try {
      const remaining = await admin.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [
        db.name,
      ]);
      expect(remaining.rowCount).toBe(0);
    } finally {
      await admin.end();
    }
  });

  it('recreates a database that already exists (a leftover of a crashed run)', async () => {
    const first = await createTestDatabase('teardown_leftover');
    await first.owner.query(`CREATE TABLE leftover (id int)`);
    await Promise.all([first.owner.end(), first.app.end()]); // "crash": never dropped

    const second = await createTestDatabase('teardown_leftover');
    try {
      const table = await second.owner.query(`SELECT to_regclass('public.leftover') AS t`);
      expect(table.rows[0]?.t).toBeNull();
    } finally {
      await second.drop();
    }
  });

  it('refuses names that could reach a non-test database', async () => {
    for (const name of [
      '',
      'Robert"; DROP DATABASE tableflow; --',
      '../tableflow',
      'a b',
      '1abc',
    ]) {
      await expect(createTestDatabase(name)).rejects.toThrow(/must match/);
    }
  });
});

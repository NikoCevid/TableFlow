import { uuidv7 } from '@tableflow/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readMigrations } from '../src/migrations.ts';
import {
  type TestDatabase,
  createTestDatabase,
  sqlStateOfRejection,
} from '../src/testing/index.ts';

/**
 * A-220, expand step: a READY catalogue picture no longer needs `rights_note`.
 * The migration changes a rule, never a row.
 */

const BEFORE = '20261210120000_languages';
const MIGRATION = '20261211120000_catalog_image_rights_optional';

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase('catalog_rights_migration', { upTo: BEFORE });
}, 120_000);

afterAll(async () => {
  await db.drop();
});

async function picture(note: string | null): Promise<string> {
  const id = uuidv7();
  await db.owner.query(
    `INSERT INTO catalog_images (id, storage_path, content_type, size_bytes, rights_note)
     VALUES ($1, $2, 'image/jpeg', 100, $3)`,
    [id, `uploads/catalog/${id}`, note],
  );
  return id;
}
const ready = (id: string) =>
  db.owner.query(
    `UPDATE catalog_images SET status = 'READY', content_type = 'image/webp' WHERE id = $1`,
    [id],
  );
// xmin: the transaction that wrote the row last. Unchanged = not rewritten.
const rows = async () =>
  (await db.owner.query('SELECT xmin::text, c.* FROM catalog_images AS c ORDER BY id')).rows;

describe(MIGRATION, () => {
  it('keeps every row as it was, value for value, and then asks for no note', async () => {
    await ready(await picture('Licenca proizvođača, ugovor 12/2026'));
    await picture('  Vlastita fotografija  ');
    const without = await picture(null);
    expect(await sqlStateOfRejection(ready(without))).toBe('23514');
    const before = await rows();
    expect(before).toHaveLength(3);

    const found = readMigrations().find(({ name }) => name === MIGRATION);
    if (found === undefined) throw new Error('no migration');
    await db.owner.query(found.sql);

    expect(await rows()).toEqual(before);
    await ready(without);
    expect(await rows()).toContainEqual(
      expect.objectContaining({ id: without, status: 'READY', rights_note: null }),
    );
  });

  it('a READY picture is still WebP, and its old note still cannot be changed', async () => {
    const id = await picture('Vlastita fotografija');
    expect(
      await sqlStateOfRejection(
        db.owner.query(`UPDATE catalog_images SET status = 'READY' WHERE id = $1`, [id]),
      ),
    ).toBe('23514');
    await ready(id);
    for (const note of ['Druga', null]) {
      expect(
        await sqlStateOfRejection(
          db.owner.query('UPDATE catalog_images SET rights_note = $2 WHERE id = $1', [id, note]),
        ),
      ).toBe('TF002');
    }
  });
});

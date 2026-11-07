import { uuidv7 } from '@tableflow/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DB_ERROR_CODES as E } from '../src/errors.ts';
import {
  type TestDatabase,
  type VenueFixture,
  createTestDatabase,
  createVenueFixture,
  inRolledBackContext,
  sqlStateOfRejection,
} from '../src/testing/index.ts';

/** What the database itself guarantees about floor plans, whatever the API does (A-183). */

let db: TestDatabase;
let a: VenueFixture;
let b: VenueFixture;

beforeAll(async () => {
  db = await createTestDatabase('floor_plans');
  a = await createVenueFixture(db.owner, 'A');
  b = await createVenueFixture(db.owner, 'B');
});

afterAll(async () => {
  await db.drop();
});

async function plan(venue: VenueFixture = a): Promise<string> {
  const id = uuidv7();
  await db.owner.query(`INSERT INTO floor_plans (id, venue_id, name) VALUES ($1, $2, $3)`, [
    id,
    venue.venueId,
    `Plan ${id}`,
  ]);
  return id;
}

async function revision(
  planId: string,
  kind: 'DRAFT' | 'PUBLISHED',
  number: number | null,
  venue: VenueFixture = a,
): Promise<string> {
  const id = uuidv7();
  await db.owner.query(
    `INSERT INTO floor_plan_revisions (id, venue_id, floor_plan_id, kind, number, document, created_by_user_id)
     VALUES ($1, $2, $3, $4, $5, '{}', $6)`,
    [id, venue.venueId, planId, kind, number, venue.ownerUserId],
  );
  return id;
}

const place = (revisionId: string, venue: VenueFixture = a, tableId = venue.tableId) =>
  db.owner.query(
    `INSERT INTO floor_plan_revision_tables (venue_id, revision_id, table_id, element_id)
     VALUES ($1, $2, $3, $4)`,
    [venue.venueId, revisionId, tableId, uuidv7()],
  );

describe('tenant integrity', () => {
  it('a revision cannot place a table of another venue', async () => {
    const draft = await revision(await plan(), 'DRAFT', null);
    expect(await sqlStateOfRejection(place(draft, a, b.tableId))).toBe(E.FOREIGN_KEY_VIOLATION);
  });

  it('a revision cannot belong to a plan of another venue', async () => {
    const theirs = await plan(b);
    expect(await sqlStateOfRejection(revision(theirs, 'DRAFT', null, a))).toBe(
      E.FOREIGN_KEY_VIOLATION,
    );
  });

  it('venue_id never changes', async () => {
    const id = await plan();
    const draft = await revision(id, 'DRAFT', null);
    for (const [table, key] of [
      ['floor_plans', id],
      ['floor_plan_revisions', draft],
    ] as const) {
      expect(
        await sqlStateOfRejection(
          db.owner.query(`UPDATE ${table} SET venue_id = $1 WHERE id = $2`, [b.venueId, key]),
        ),
        table,
      ).not.toBeNull();
    }
  });

  it('a table on a floor plan cannot be removed for good, only soft deleted', async () => {
    const venue = await createVenueFixture(db.owner, 'Placed');
    await place(await revision(await plan(venue), 'DRAFT', null, venue), venue);
    expect(
      await sqlStateOfRejection(
        db.owner.query(`DELETE FROM tables WHERE id = $1`, [venue.tableId]),
      ),
    ).toBe(E.FOREIGN_KEY_VIOLATION);
  });
});

describe('drafts and published versions', () => {
  it('at most one draft per floor plan', async () => {
    const id = await plan();
    await revision(id, 'DRAFT', null);
    expect(await sqlStateOfRejection(revision(id, 'DRAFT', null))).toBe(E.UNIQUE_VIOLATION);
  });

  it('a version number is used once per floor plan', async () => {
    const id = await plan();
    await revision(id, 'PUBLISHED', 1);
    expect(await sqlStateOfRejection(revision(id, 'PUBLISHED', 1))).toBe(E.UNIQUE_VIOLATION);
  });

  it('a draft has no number; a published version has one', async () => {
    const id = await plan();
    expect(await sqlStateOfRejection(revision(id, 'DRAFT', 1))).toBe(E.CHECK_VIOLATION);
    expect(await sqlStateOfRejection(revision(id, 'PUBLISHED', null))).toBe(E.CHECK_VIOLATION);
  });

  it('a published version and its tables never change, for anyone', async () => {
    const venue = await createVenueFixture(db.owner, 'Immutable');
    const published = await revision(await plan(venue), 'PUBLISHED', 1, venue);
    await place(published, venue);
    for (const sql of [
      `UPDATE floor_plan_revisions SET document = '{"changed":true}' WHERE id = $1`,
      `DELETE FROM floor_plan_revisions WHERE id = $1`,
      `UPDATE floor_plan_revision_tables SET element_id = gen_random_uuid() WHERE revision_id = $1`,
      `DELETE FROM floor_plan_revision_tables WHERE revision_id = $1`,
    ]) {
      expect(await sqlStateOfRejection(db.owner.query(sql, [published])), sql).toBe('TF001');
    }
  });

  it('a draft can be replaced and removed, but never turned into a published version', async () => {
    const venue = await createVenueFixture(db.owner, 'Draft');
    const draft = await revision(await plan(venue), 'DRAFT', null, venue);
    await place(draft, venue);
    await db.owner.query(`UPDATE floor_plan_revisions SET document = '{"a":1}' WHERE id = $1`, [
      draft,
    ]);
    expect(
      await sqlStateOfRejection(
        db.owner.query(
          `UPDATE floor_plan_revisions SET kind = 'PUBLISHED', number = 1 WHERE id = $1`,
          [draft],
        ),
      ),
    ).toBe('TF001');
    await db.owner.query(`DELETE FROM floor_plan_revision_tables WHERE revision_id = $1`, [draft]);
    await db.owner.query(`DELETE FROM floor_plan_revisions WHERE id = $1`, [draft]);
  });

  it('a locked floor plan has a published version', async () => {
    const id = await plan();
    expect(
      await sqlStateOfRejection(
        db.owner.query(`UPDATE floor_plans SET state = 'LOCKED' WHERE id = $1`, [id]),
      ),
    ).toBe(E.CHECK_VIOLATION);
  });

  it('a document is an object of bounded size', async () => {
    const id = uuidv7();
    const insert = (document: string) =>
      db.owner.query(
        `INSERT INTO floor_plan_revisions (id, venue_id, floor_plan_id, kind, document, created_by_user_id)
         VALUES ($1, $2, $3, 'DRAFT', $4::jsonb, $5)`,
        [id, a.venueId, planForSize, document, a.ownerUserId],
      );
    const planForSize = await plan();
    expect(await sqlStateOfRejection(insert('[]'))).toBe(E.CHECK_VIOLATION);
    expect(await sqlStateOfRejection(insert(JSON.stringify({ x: 'x'.repeat(200_001) })))).toBe(
      E.CHECK_VIOLATION,
    );
  });

  it('two floor plans of a venue need different names, until one is deleted', async () => {
    const insert = (id: string) =>
      db.owner.query(`INSERT INTO floor_plans (id, venue_id, name) VALUES ($1, $2, 'Terasa')`, [
        id,
        a.venueId,
      ]);
    const first = uuidv7();
    await insert(first);
    expect(await sqlStateOfRejection(insert(uuidv7()))).toBe(E.UNIQUE_VIOLATION);
    await db.owner.query(`UPDATE floor_plans SET deleted_at = now() WHERE id = $1`, [first]);
    await insert(uuidv7());
  });
});

describe('the runtime role', () => {
  it('works inside its venue, and sees nothing of another', async () => {
    const theirs = await plan(b);
    await inRolledBackContext(db.app, { venueId: a.venueId }, async (client) => {
      const id = uuidv7();
      await client.query(`INSERT INTO floor_plans (id, venue_id, name) VALUES ($1, $2, 'Moj')`, [
        id,
        a.venueId,
      ]);
      const seen = await client.query(`SELECT 1 FROM floor_plans WHERE id = $1`, [theirs]);
      expect(seen.rowCount).toBe(0);
    });
  });
});

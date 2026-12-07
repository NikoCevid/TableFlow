import { uuidv7 } from '@tableflow/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DB_ERROR_CODES as E,
  InvalidTenantContextError,
  type PrismaClient,
  createPrismaClient,
  sqlStateOf,
  withTenantContext,
} from '../src/index.ts';
import {
  type TestDatabase,
  type VenueFixture,
  createTestDatabase,
  createVenueFixture,
} from '../src/testing/index.ts';

/**
 * Smoke test of the generated Prisma client used exactly as the application
 * will use it: runtime role + withTenantContext().
 */

let db: TestDatabase;
let prisma: PrismaClient;
let a: VenueFixture;
let b: VenueFixture;

beforeAll(async () => {
  db = await createTestDatabase('prisma');
  a = await createVenueFixture(db.owner, 'A');
  b = await createVenueFixture(db.owner, 'B');
  prisma = createPrismaClient({ connectionString: db.appUrl, maxConnections: 5 });
});

afterAll(async () => {
  await prisma.$disconnect();
  await db.drop();
});

const BUSINESS_DATE = new Date('2026-10-06T00:00:00.000Z');

async function placeOrder(venue: VenueFixture, quantity = 2) {
  return withTenantContext(prisma, { venueId: venue.venueId }, async (tx) => {
    const numberRows = await tx.$queryRaw<{ number: number }[]>`
      SELECT next_order_number(${venue.venueId}::uuid, ${'2026-10-06'}::date) AS number`;
    const number = numberRows[0]?.number ?? 0;
    const unit = venue.productPrice;
    const modifiers = venue.modifierPrice;
    const lineTotal = (unit + modifiers) * quantity;

    const order = await tx.order.create({
      data: {
        venueId: venue.venueId,
        tableId: venue.tableId,
        guestSessionId: venue.guestSessionId,
        businessDate: BUSINESS_DATE,
        number,
        currency: 'EUR',
        totalGross: lineTotal,
        guestNote: 'Bez šećera',
        // Nested rows inherit venue_id from the parent through the composite
        // foreign key; it must NOT be passed again here.
        items: {
          create: [
            {
              productId: venue.productId,
              productNameSnapshot: 'Espresso',
              unitPriceGross: unit,
              quantity,
              modifiersTotalGross: modifiers,
              lineTotalGross: lineTotal,
              modifiers: {
                create: [
                  {
                    modifierId: venue.modifierId,
                    nameSnapshot: 'Zobeno mlijeko',
                    groupNameSnapshot: 'Mlijeko',
                    priceDeltaGross: modifiers,
                  },
                ],
              },
            },
          ],
        },
        statusHistory: {
          create: [
            { toStatus: 'PENDING', actorType: 'GUEST', actorGuestSessionId: venue.guestSessionId },
          ],
        },
      },
      include: { items: { include: { modifiers: true } }, statusHistory: true },
    });

    const seqRows = await tx.$queryRaw<
      { seq: bigint }[]
    >`SELECT next_venue_event_seq(${venue.venueId}::uuid) AS seq`;
    const event = await tx.outboxEvent.create({
      data: {
        venueId: venue.venueId,
        seq: seqRows[0]?.seq ?? 0n,
        type: 'order.created',
        aggregateType: 'order',
        aggregateId: order.id,
        payload: { type: 'order.created', id: order.id, version: order.version },
      },
    });
    return { order, event };
  });
}

describe('creating an order graph', () => {
  it('writes order, items, modifiers, history and outbox event in one transaction', async () => {
    const { order, event } = await placeOrder(a);

    expect(order.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    ); // UUIDv7
    expect(order).toMatchObject({
      venueId: a.venueId,
      status: 'PENDING',
      version: 0,
      currency: 'EUR',
      totalGross: 560,
      number: 1,
      guestNote: 'Bez šećera',
    });
    expect(order.businessDate.toISOString().slice(0, 10)).toBe('2026-10-06');

    expect(order.items).toHaveLength(1);
    const item = order.items[0];
    expect(item).toMatchObject({
      venueId: a.venueId, // inherited from the parent
      orderId: order.id,
      quantity: 2,
      unitPriceGross: 250,
      modifiersTotalGross: 30,
      lineTotalGross: 560,
    });
    expect(item?.modifiers).toHaveLength(1);
    expect(item?.modifiers[0]).toMatchObject({ venueId: a.venueId, priceDeltaGross: 30 });
    expect(order.statusHistory).toHaveLength(1);
    expect(order.statusHistory[0]).toMatchObject({
      venueId: a.venueId,
      fromStatus: null,
      toStatus: 'PENDING',
    });

    expect(typeof event.seq).toBe('bigint');
    expect(event.seq).toBe(1n);
    expect(event.publishedAt).toBeNull();
    expect(event.payload).toEqual({ type: 'order.created', id: order.id, version: 0 });
  });

  it('nested createMany on an order also inherits venue_id from the parent', async () => {
    const order = await withTenantContext(prisma, { venueId: a.venueId }, async (tx) => {
      const numberRows = await tx.$queryRaw<{ number: number }[]>`
        SELECT next_order_number(${a.venueId}::uuid, ${'2026-10-06'}::date) AS number`;
      return tx.order.create({
        data: {
          venueId: a.venueId,
          tableId: a.tableId,
          guestSessionId: a.guestSessionId,
          businessDate: BUSINESS_DATE,
          number: numberRows[0]?.number ?? 0,
          currency: 'EUR',
          totalGross: 250 + 2 * 320,
          items: {
            createMany: {
              // No venueId here: it comes from the order through the composite foreign key.
              data: [
                {
                  productId: a.productId,
                  productNameSnapshot: 'Espresso',
                  unitPriceGross: 250,
                  quantity: 1,
                  lineTotalGross: 250,
                  position: 0,
                },
                {
                  productId: a.secondProductId,
                  productNameSnapshot: 'Cappuccino',
                  unitPriceGross: 320,
                  quantity: 2,
                  lineTotalGross: 640,
                  position: 1,
                },
              ],
            },
          },
        },
        include: { items: { orderBy: { position: 'asc' } } },
      });
    });
    expect(
      order.items.map((item) => [item.venueId, item.productNameSnapshot, item.lineTotalGross]),
    ).toEqual([
      [a.venueId, 'Espresso', 250],
      [a.venueId, 'Cappuccino', 640],
    ]);
  });

  it('money stays an integer end to end', async () => {
    const { order } = await placeOrder(a, 3);
    expect(Number.isInteger(order.totalGross)).toBe(true);
    expect(order.totalGross).toBe(840);
    const stored = await db.owner.query<{ total_gross: number; pg_type: string }>(
      `SELECT total_gross, pg_typeof(total_gross)::text AS pg_type FROM orders WHERE id = $1`,
      [order.id],
    );
    expect(stored.rows[0]).toEqual({ total_gross: 840, pg_type: 'integer' });
  });

  it('nothing is written when the transaction fails', async () => {
    const before = await db.owner.query<{ n: string }>(
      `SELECT count(*) AS n FROM orders WHERE venue_id = $1`,
      [a.venueId],
    );
    const counterBefore = await db.owner.query<{ last_number: number }>(
      `SELECT last_number FROM order_number_counters WHERE venue_id = $1`,
      [a.venueId],
    );

    await expect(
      withTenantContext(prisma, { venueId: a.venueId }, async (tx) => {
        await tx.$queryRaw`SELECT next_order_number(${a.venueId}::uuid, ${'2026-10-06'}::date)`;
        await tx.category.create({ data: { venueId: a.venueId, nameI18n: { hr: 'Privremeno' } } });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    const after = await db.owner.query<{ n: string }>(
      `SELECT count(*) AS n FROM orders WHERE venue_id = $1`,
      [a.venueId],
    );
    const counterAfter = await db.owner.query<{ last_number: number }>(
      `SELECT last_number FROM order_number_counters WHERE venue_id = $1`,
      [a.venueId],
    );
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
    expect(counterAfter.rows[0]?.last_number).toBe(counterBefore.rows[0]?.last_number); // no number consumed
    const leftovers = await db.owner.query(
      `SELECT 1 FROM categories WHERE name_i18n ->> 'hr' = 'Privremeno'`,
    );
    expect(leftovers.rowCount).toBe(0);
  });

  it('a wrong total is rejected at commit and surfaces as TF008', async () => {
    const attempt = withTenantContext(prisma, { venueId: a.venueId }, async (tx) => {
      await tx.order.create({
        data: {
          venueId: a.venueId,
          tableId: a.tableId,
          guestSessionId: a.guestSessionId,
          businessDate: BUSINESS_DATE,
          number: 9001,
          currency: 'EUR',
          totalGross: 1, // does not match the line below
          items: {
            create: [
              {
                productId: a.productId,
                productNameSnapshot: 'Espresso',
                unitPriceGross: 250,
                quantity: 1,
                lineTotalGross: 250,
              },
            ],
          },
        },
      });
    });
    const error = await attempt.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeDefined();
    expect(sqlStateOf(error)).toBe(E.TOTALS_MISMATCH);
    const stored = await db.owner.query(`SELECT 1 FROM orders WHERE number = 9001`);
    expect(stored.rowCount).toBe(0);
  });
});

describe('compare-and-swap through Prisma', () => {
  it('updateMany with the expected version succeeds once and then matches nothing', async () => {
    const { order } = await placeOrder(a);
    const confirm = () =>
      withTenantContext(prisma, { venueId: a.venueId, userId: a.waiterUserId }, (tx) =>
        tx.order.updateMany({
          where: { id: order.id, status: 'PENDING', version: 0 },
          data: {
            status: 'CONFIRMED',
            version: { increment: 1 },
            acknowledgedAt: new Date(),
            acknowledgedByUserId: a.waiterUserId,
          },
        }),
      );
    expect((await confirm()).count).toBe(1);
    expect((await confirm()).count).toBe(0);
  });

  it('database rule violations surface with their SQLSTATE', async () => {
    const { order } = await placeOrder(a);
    const update = (data: Parameters<PrismaClient['order']['updateMany']>[0]['data']) =>
      withTenantContext(prisma, { venueId: a.venueId, userId: a.secondWaiterUserId }, (tx) =>
        tx.order.updateMany({ where: { id: order.id }, data }),
      ).then(
        () => 'no error',
        (reason: unknown) => sqlStateOf(reason),
      );

    expect(await update({ status: 'CONFIRMED' })).toBe(E.VERSION_CONFLICT); // version not bumped
    expect(await update({ status: 'READY', version: { increment: 1 } })).toBe(
      E.INVALID_ORDER_TRANSITION,
    );
    // A-201 part 4: the runtime role holds UPDATE on the workflow columns only;
    // the amounts cannot even be named (the trigger, TF002, is the second line).
    expect(await update({ totalGross: 1, version: { increment: 1 } })).toBe(
      E.INSUFFICIENT_PRIVILEGE,
    );
    expect(await update({ guestNote: null, version: { increment: 1 } })).toBe(
      E.INSUFFICIENT_PRIVILEGE,
    );
    expect(await update({ status: 'CONFIRMED', version: { increment: 1 } })).toBe('no error');
    expect(await update({ status: 'CANCELLED', version: { increment: 1 } })).toBe(
      E.CANCEL_REASON_REQUIRED,
    );
    expect(
      await update({
        status: 'CANCELLED',
        version: { increment: 1 },
        cancelReason: 'Gost je otišao',
      }),
    ).toBe(E.CANCEL_REASON_CODE_REQUIRED);
    expect(
      await update({
        status: 'CANCELLED',
        version: { increment: 1 },
        cancelReason: 'Gost je otišao',
        cancelReasonCode: 'ASK_STAFF',
      }),
    ).toBe('no error');
    expect(await update({ status: 'CONFIRMED', version: { increment: 1 } })).toBe(E.ORDER_TERMINAL);
  });
});

describe('tenant isolation through Prisma', () => {
  it('without a context every model is empty', async () => {
    expect(await prisma.venue.count()).toBe(0);
    expect(await prisma.product.count()).toBe(0);
    expect(await prisma.order.count()).toBe(0);
    expect(await prisma.user.count()).toBe(0);
    await withTenantContext(prisma, {}, async (tx) => {
      expect(await tx.venue.count()).toBe(0);
      expect(await tx.table.count()).toBe(0);
    });
  });

  it('context A reads A only, context B reads B only', async () => {
    await placeOrder(b);
    const read = (venue: VenueFixture) =>
      withTenantContext(prisma, { venueId: venue.venueId }, async (tx) => ({
        venues: (await tx.venue.findMany({ select: { id: true } })).map((row) => row.id),
        productVenues: [
          ...new Set(
            (await tx.product.findMany({ select: { venueId: true } })).map((row) => row.venueId),
          ),
        ],
        orderVenues: [
          ...new Set(
            (await tx.order.findMany({ select: { venueId: true } })).map((row) => row.venueId),
          ),
        ],
        tables: await tx.table.count(),
      }));

    expect(await read(a)).toEqual({
      venues: [a.venueId],
      productVenues: [a.venueId],
      orderVenues: [a.venueId],
      tables: 2,
    });
    expect(await read(b)).toEqual({
      venues: [b.venueId],
      productVenues: [b.venueId],
      orderVenues: [b.venueId],
      tables: 2,
    });
  });

  it('another tenant’s rows cannot be read, updated or linked by id', async () => {
    await withTenantContext(prisma, { venueId: a.venueId, userId: a.ownerUserId }, async (tx) => {
      expect(await tx.product.findUnique({ where: { id: b.productId } })).toBeNull();
      expect(await tx.table.findFirst({ where: { id: b.tableId } })).toBeNull();
      expect(
        (await tx.product.updateMany({ where: { id: b.productId }, data: { priceGross: 1 } }))
          .count,
      ).toBe(0);
    });

    const crossTenant = withTenantContext(prisma, { venueId: a.venueId }, (tx) =>
      tx.product.create({
        data: {
          venueId: a.venueId,
          categoryId: b.categoryId,
          nameI18n: { hr: 'Krađa' },
          priceGross: 100,
        },
      }),
    );
    expect(sqlStateOf(await crossTenant.catch((reason: unknown) => reason))).toBe(
      E.FOREIGN_KEY_VIOLATION,
    );

    const foreignVenue = withTenantContext(prisma, { venueId: a.venueId }, (tx) =>
      tx.category.create({ data: { venueId: b.venueId, nameI18n: { hr: 'Podmetnuto' } } }),
    );
    expect(sqlStateOf(await foreignVenue.catch((reason: unknown) => reason))).toBe(E.RLS_VIOLATION);

    const price = await db.owner.query<{ price_gross: number }>(
      `SELECT price_gross FROM products WHERE id = $1`,
      [b.productId],
    );
    expect(price.rows[0]?.price_gross).toBe(250);
  });

  it('the context never leaks to the next transaction on the same connection', async () => {
    const single = createPrismaClient({ connectionString: db.appUrl, maxConnections: 1 });
    try {
      for (let round = 0; round < 3; round += 1) {
        expect(
          await withTenantContext(single, { venueId: a.venueId }, (tx) => tx.table.count()),
        ).toBe(2);
        expect(await single.table.count()).toBe(0); // same physical connection, no context
        expect(await withTenantContext(single, {}, (tx) => tx.table.count())).toBe(0);
        await expect(
          withTenantContext(single, { venueId: b.venueId }, () =>
            Promise.reject(new Error('rollback')),
          ),
        ).rejects.toThrow('rollback');
        expect(await single.table.count()).toBe(0);
      }
    } finally {
      await single.$disconnect();
    }
  });

  it('a user context lists "my venues" without any venue context', async () => {
    const venues = await withTenantContext(prisma, { userId: a.waiterUserId }, (tx) =>
      tx.venue.findMany({ select: { id: true, name: true } }),
    );
    expect(venues).toEqual([{ id: a.venueId, name: 'Venue A' }]);
  });
});

describe('snapshot isolation', () => {
  it('a snapshot transaction keeps seeing the state of its first read; a normal one does not', async () => {
    const priceOf = async (tx: Parameters<Parameters<typeof withTenantContext>[2]>[0]) =>
      (
        await tx.product.findFirst({
          where: { id: a.secondProductId },
          select: { priceGross: true },
        })
      )?.priceGross;
    const change = (price: number) =>
      db.owner.query('UPDATE products SET price_gross = $1 WHERE id = $2', [
        price,
        a.secondProductId,
      ]);
    const original = await withTenantContext(prisma, { venueId: a.venueId }, priceOf);
    if (original === undefined) throw new Error('fixture product missing');

    try {
      const snapshot = await withTenantContext(
        prisma,
        { venueId: a.venueId },
        async (tx) => {
          const before = await priceOf(tx);
          await change(original + 100);
          return [before, await priceOf(tx)];
        },
        { isolation: 'snapshot' },
      );
      expect(snapshot).toEqual([original, original]);

      await change(original);
      const readCommitted = await withTenantContext(prisma, { venueId: a.venueId }, async (tx) => {
        const before = await priceOf(tx);
        await change(original + 100);
        return [before, await priceOf(tx)];
      });
      expect(readCommitted).toEqual([original, original + 100]);
    } finally {
      await change(original);
    }
  });

  it('the tenant context still applies inside a snapshot transaction', async () => {
    const seen = await withTenantContext(
      prisma,
      { venueId: a.venueId },
      (tx) => tx.product.findMany({ select: { venueId: true } }),
      { isolation: 'snapshot' },
    );
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((row) => row.venueId === a.venueId)).toBe(true);
  });
});

describe('withTenantContext() input validation', () => {
  it.each(['not-a-uuid', "'; DROP TABLE orders; --", '123', ' ', 'a'.repeat(36)])(
    'refuses a malformed venue id %j before touching the database',
    async (value) => {
      await expect(
        withTenantContext(prisma, { venueId: value }, (tx) => tx.venue.count()),
      ).rejects.toBeInstanceOf(InvalidTenantContextError);
      await expect(
        withTenantContext(prisma, { userId: value }, (tx) => tx.venue.count()),
      ).rejects.toBeInstanceOf(InvalidTenantContextError);
    },
  );

  it('the error message does not echo the rejected value', async () => {
    const error = await withTenantContext(prisma, { venueId: 'secret-looking-value' }, (tx) =>
      tx.venue.count(),
    ).catch((reason: unknown) => reason);
    expect((error as Error).message).not.toContain('secret-looking-value');
  });

  it('treats null and undefined as "no context" and accepts uppercase UUIDs', async () => {
    expect(
      await withTenantContext(prisma, { venueId: null, userId: undefined }, (tx) =>
        tx.venue.count(),
      ),
    ).toBe(0);
    expect(
      await withTenantContext(prisma, { venueId: a.venueId.toUpperCase() }, (tx) =>
        tx.venue.count(),
      ),
    ).toBe(1);
  });
});

describe('privileges as seen through Prisma', () => {
  it('a member can rename themselves (column-level grant covers updated_at)', async () => {
    const updated = await withTenantContext(
      prisma,
      { venueId: a.venueId, userId: a.waiterUserId },
      (tx) => tx.user.update({ where: { id: a.waiterUserId }, data: { name: 'Konobar Ivo' } }),
    );
    expect(updated.name).toBe('Konobar Ivo');
  });

  it('privileged user columns cannot be written', async () => {
    const attempt = withTenantContext(
      prisma,
      { venueId: a.venueId, userId: a.waiterUserId },
      (tx) => tx.user.update({ where: { id: a.waiterUserId }, data: { isPlatformAdmin: true } }),
    );
    expect(sqlStateOf(await attempt.catch((reason: unknown) => reason))).toBe('42501');
    const row = await db.owner.query<{ is_platform_admin: boolean }>(
      `SELECT is_platform_admin FROM users WHERE id = $1`,
      [a.waiterUserId],
    );
    expect(row.rows[0]?.is_platform_admin).toBe(false);
  });

  it('venue settings can be updated; venue status cannot', async () => {
    const updated = await withTenantContext(
      prisma,
      { venueId: a.venueId, userId: a.ownerUserId },
      (tx) =>
        tx.venue.update({
          where: { id: a.venueId },
          data: { acceptanceMode: 'AUTO', guestSessionTtlMinutes: 120, version: { increment: 1 } },
        }),
    );
    expect(updated).toMatchObject({
      acceptanceMode: 'AUTO',
      guestSessionTtlMinutes: 120,
      version: 1,
    });

    const attempt = withTenantContext(prisma, { venueId: a.venueId, userId: a.ownerUserId }, (tx) =>
      tx.venue.update({ where: { id: a.venueId }, data: { status: 'ARCHIVED' } }),
    );
    expect(sqlStateOf(await attempt.catch((reason: unknown) => reason))).toBe('42501');
  });

  it('deleting is impossible where the runtime role has no DELETE privilege', async () => {
    const attempt = withTenantContext(prisma, { venueId: a.venueId, userId: a.ownerUserId }, (tx) =>
      tx.product.deleteMany({ where: { venueId: a.venueId } }),
    );
    expect(sqlStateOf(await attempt.catch((reason: unknown) => reason))).toBe('42501');
  });

  it('audit rows without a venue must be written with createMany (no RETURNING)', async () => {
    const written = await withTenantContext(prisma, { userId: a.ownerUserId }, (tx) =>
      tx.auditLog.createMany({
        data: [
          {
            id: uuidv7(),
            actorType: 'STAFF',
            actorUserId: a.ownerUserId,
            action: 'auth.login_succeeded',
            entityType: 'user',
            entityId: a.ownerUserId,
          },
        ],
      }),
    );
    expect(written.count).toBe(1);

    const venueScoped = await withTenantContext(
      prisma,
      { venueId: a.venueId, userId: a.ownerUserId },
      (tx) =>
        tx.auditLog.create({
          data: {
            venueId: a.venueId,
            actorType: 'STAFF',
            actorUserId: a.ownerUserId,
            action: 'product.price_changed',
            entityType: 'product',
            entityId: a.productId,
            before: { priceGross: 250 },
            after: { priceGross: 270 },
          },
        }),
    );
    expect(venueScoped.after).toEqual({ priceGross: 270 });
  });

  it('SECURITY DEFINER lookups are callable through Prisma without a context', async () => {
    const rows = await prisma.$queryRaw<{ venue_id: string; table_id: string }[]>`
      SELECT venue_id, table_id FROM resolve_qr_token(${a.qrTokenHash})`;
    expect(rows).toEqual([{ venue_id: a.venueId, table_id: a.tableId }]);
  });
});

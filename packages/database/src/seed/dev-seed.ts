import { createHash } from 'node:crypto';
import { type Algorithm, hash } from '@node-rs/argon2';
import type { AppEnv } from '@tableflow/config';
import { ARGON2ID_PARAMS, oibCheckDigit } from '@tableflow/shared';
import type { PrismaClient } from '../client.ts';

/**
 * Development seed. Reproducible (fixed ids and tokens) and idempotent
 * (running it twice leaves exactly the same rows).
 *
 * DEVELOPMENT AND TEST ONLY. The QR tokens below are public knowledge, so this
 * must never run against staging or production; assertSeedAllowed() enforces it.
 */

export class SeedNotAllowedError extends Error {
  constructor(appEnv: string) {
    super(`Refusing to seed: APP_ENV is "${appEnv}". The seed only runs in development or test.`);
    this.name = 'SeedNotAllowedError';
  }
}

export function assertSeedAllowed(appEnv: AppEnv): void {
  if (appEnv !== 'development' && appEnv !== 'test') throw new SeedNotAllowedError(appEnv);
}

/** Fixed, valid UUIDv7-shaped ids: 00000000-0000-7000-8000-<group><index>. */
const id = (group: number, index: number): string =>
  `00000000-0000-7000-8000-${String(group).padStart(4, '0')}${String(index).padStart(8, '0')}`;

export const SEED_IDS = {
  venue: id(1, 1),
  users: {
    owner: id(2, 1),
    waiter: id(2, 3),
    platformAdmin: id(2, 9),
  },
  members: {
    owner: id(3, 1),
    waiter: id(3, 3),
  },
  table: (number: number) => id(4, number),
  qrCode: (number: number) => id(5, number),
  categories: { coffee: id(6, 1), juices: id(6, 2), beer: id(6, 3) },
  product: (index: number) => id(7, index),
  modifierGroups: { milk: id(8, 1) },
  modifier: (index: number) => id(9, index),
} as const;

export const SEED_EMAILS = {
  owner: 'owner@kafic-demo.test',
  waiter: 'waiter@kafic-demo.test',
  platformAdmin: 'admin@tableflow.test',
} as const;

/**
 * DEVELOPMENT ONLY password of every seeded user. Documented here and nowhere
 * else. The seed refuses to run outside development/test, so this password can
 * never exist in a staging or production database.
 */
export const SEED_DEV_PASSWORD = 'tableflow-dev-password';

export const SEED_TABLE_COUNT = 8;

/**
 * Deterministic development QR token for a table: 43 base64url characters,
 * the same shape as a real 256-bit token, derived from a fixed string.
 */
export function devQrToken(tableNumber: number): string {
  return createHash('sha256').update(`tableflow-dev-qr-table-${tableNumber}`).digest('base64url');
}

export function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** A checksum-valid OIB that is obviously synthetic (ten zeros + check digit). */
const DEMO_OIB = `0000000000${oibCheckDigit('0000000000')}`;

interface SeedProduct {
  readonly index: number;
  readonly category: keyof typeof SEED_IDS.categories;
  readonly hr: string;
  readonly en: string;
  readonly priceGross: number;
  /** The price on SEED_BASE_PRICE_DATE (A-225): the same or lower; one drink has none. */
  readonly basePriceGross?: number;
  readonly withMilk?: boolean;
}

/** The reference date a venue starts with (venues.base_price_reference_date). */
export const SEED_BASE_PRICE_DATE = '2026-09-10';

/** Prices are gross, in cents. */
const PRODUCTS: readonly SeedProduct[] = [
  {
    index: 1,
    category: 'coffee',
    hr: 'Espresso',
    en: 'Espresso',
    priceGross: 180,
    basePriceGross: 170,
  },
  {
    index: 2,
    category: 'coffee',
    hr: 'Macchiato',
    en: 'Macchiato',
    priceGross: 200,
    basePriceGross: 200,
    withMilk: true,
  },
  {
    index: 3,
    category: 'coffee',
    hr: 'Cappuccino',
    en: 'Cappuccino',
    priceGross: 240,
    basePriceGross: 230,
    withMilk: true,
  },
  {
    index: 4,
    category: 'coffee',
    hr: 'Bijela kava',
    en: 'Caffè latte',
    priceGross: 260,
    basePriceGross: 260,
    withMilk: true,
  },
  {
    index: 5,
    category: 'juices',
    hr: 'Cijeđena naranča',
    en: 'Fresh orange juice',
    priceGross: 420,
    basePriceGross: 400,
  },
  {
    index: 6,
    category: 'juices',
    hr: 'Sok od jabuke',
    en: 'Apple juice',
    priceGross: 320,
    basePriceGross: 320,
  },
  {
    index: 7,
    category: 'juices',
    hr: 'Limunada',
    en: 'Lemonade',
    priceGross: 350,
    basePriceGross: 350,
  },
  {
    index: 8,
    category: 'beer',
    hr: 'Točeno pivo 0,5 l',
    en: 'Draught beer 0.5 l',
    priceGross: 450,
    basePriceGross: 420,
  },
  {
    index: 9,
    category: 'beer',
    hr: 'Bezalkoholno pivo 0,33 l',
    en: 'Alcohol-free beer 0.33 l',
    priceGross: 380,
  },
];

const MILK_MODIFIERS = [
  { index: 1, hr: 'Zobeno mlijeko', en: 'Oat milk', priceDeltaGross: 50 },
  { index: 2, hr: 'Sojino mlijeko', en: 'Soy milk', priceDeltaGross: 50 },
  { index: 3, hr: 'Mlijeko bez laktoze', en: 'Lactose-free milk', priceDeltaGross: 40 },
] as const;

/**
 * Whether the demo venue exists already. `seed --if-empty` (the demo stack,
 * A-178) seeds only a fresh database, so a restart never reverts what was
 * changed in the admin console; a full re-seed is `pnpm db:seed`.
 */
export async function isDevelopmentDataSeeded(prisma: PrismaClient): Promise<boolean> {
  const venue = await prisma.venue.findUnique({
    where: { id: SEED_IDS.venue },
    select: { id: true },
  });
  return venue !== null;
}

export interface SeedResult {
  readonly venueId: string;
  readonly qrTokens: readonly { readonly tableNumber: number; readonly token: string }[];
}

/**
 * Seeds the demo venue. `prisma` must be connected as the OWNER role: the seed
 * creates a venue and users directly, which the runtime role is not allowed to do.
 */
export async function seedDevelopmentData(
  prisma: PrismaClient,
  appEnv: AppEnv,
): Promise<SeedResult> {
  assertSeedAllowed(appEnv);

  const tableNumbers = Array.from({ length: SEED_TABLE_COUNT }, (_, index) => index + 1);

  // `Algorithm.Argon2id` is 2 (a const enum that cannot be imported under isolatedModules).
  const passwordHash = await hash(SEED_DEV_PASSWORD, {
    // Algorithm.Argon2id; a const enum value cannot be imported under isolatedModules.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment -- verified by the seed test and a CHECK constraint
    algorithm: 2 as Algorithm,
    ...ARGON2ID_PARAMS,
  });

  await prisma.$transaction(async (tx) => {
    const venue = {
      name: 'Kafić Demo',
      legalName: 'Demo ugostiteljstvo d.o.o.',
      oib: DEMO_OIB,
      address: 'Ilica 1',
      city: 'Zagreb',
      postalCode: '10000',
      contactEmail: 'info@kafic-demo.test',
      contactPhone: '+385 1 000 0000',
    };
    await tx.venue.upsert({
      where: { id: SEED_IDS.venue },
      create: { id: SEED_IDS.venue, ...venue },
      update: venue,
    });

    const users = [
      {
        id: SEED_IDS.users.owner,
        email: SEED_EMAILS.owner,
        name: 'Vlasnica Demo',
        isPlatformAdmin: false,
      },
      {
        id: SEED_IDS.users.waiter,
        email: SEED_EMAILS.waiter,
        name: 'Konobar Demo',
        isPlatformAdmin: false,
      },
      {
        id: SEED_IDS.users.platformAdmin,
        email: SEED_EMAILS.platformAdmin,
        name: 'Platform Admin',
        isPlatformAdmin: true,
      },
    ];
    for (const user of users) {
      const { id: userId, ...data } = user;
      await tx.user.upsert({ where: { id: userId }, create: user, update: data });
      // Re-seeding resets the password and clears any lockout.
      await tx.userCredential.upsert({
        where: { userId },
        create: { userId, passwordHash },
        update: { passwordHash, failedAttempts: 0, lockedUntil: null },
      });
    }

    const members = [
      { id: SEED_IDS.members.owner, userId: SEED_IDS.users.owner, roles: ['OWNER'] },
      { id: SEED_IDS.members.waiter, userId: SEED_IDS.users.waiter, roles: ['WAITER'] },
    ] as const;
    for (const member of members) {
      const roles = [...member.roles];
      await tx.venueMember.upsert({
        where: { id: member.id },
        create: { id: member.id, userId: member.userId, roles, venueId: SEED_IDS.venue },
        update: { roles, status: 'ACTIVE', deletedAt: null },
      });
    }

    for (const number of tableNumbers) {
      const table = {
        number: String(number),
        name: `Stol ${number}`,
        capacity: number <= 4 ? 2 : 4,
        area: number <= 4 ? 'Unutra' : 'Terasa',
      };
      await tx.table.upsert({
        where: { id: SEED_IDS.table(number) },
        create: { id: SEED_IDS.table(number), venueId: SEED_IDS.venue, ...table },
        update: { ...table, active: true, orderingEnabled: true, deletedAt: null },
      });

      const token = devQrToken(number);
      await tx.qrCode.upsert({
        where: { id: SEED_IDS.qrCode(number) },
        create: {
          id: SEED_IDS.qrCode(number),
          venueId: SEED_IDS.venue,
          tableId: SEED_IDS.table(number),
          tokenHash: tokenHash(token),
          tokenPrefix: token.slice(0, 8),
        },
        update: {},
      });
    }

    const categories = [
      { id: SEED_IDS.categories.coffee, nameI18n: { hr: 'Kava', en: 'Coffee' }, sortOrder: 1 },
      { id: SEED_IDS.categories.juices, nameI18n: { hr: 'Sokovi', en: 'Juices' }, sortOrder: 2 },
      { id: SEED_IDS.categories.beer, nameI18n: { hr: 'Pivo', en: 'Beer' }, sortOrder: 3 },
    ];
    for (const category of categories) {
      const { id: categoryId, ...data } = category;
      await tx.category.upsert({
        where: { id: categoryId },
        create: { id: categoryId, venueId: SEED_IDS.venue, ...data },
        update: data,
      });
    }

    await tx.modifierGroup.upsert({
      where: { id: SEED_IDS.modifierGroups.milk },
      create: {
        id: SEED_IDS.modifierGroups.milk,
        venueId: SEED_IDS.venue,
        nameI18n: { hr: 'Mlijeko', en: 'Milk' },
        minSelect: 0,
        maxSelect: 1,
      },
      update: { nameI18n: { hr: 'Mlijeko', en: 'Milk' }, minSelect: 0, maxSelect: 1 },
    });
    for (const modifier of MILK_MODIFIERS) {
      const data = {
        nameI18n: { hr: modifier.hr, en: modifier.en },
        priceDeltaGross: modifier.priceDeltaGross,
        sortOrder: modifier.index,
      };
      await tx.modifier.upsert({
        where: { id: SEED_IDS.modifier(modifier.index) },
        create: {
          id: SEED_IDS.modifier(modifier.index),
          venueId: SEED_IDS.venue,
          groupId: SEED_IDS.modifierGroups.milk,
          ...data,
        },
        update: data,
      });
    }

    for (const product of PRODUCTS) {
      const data = {
        nameI18n: { hr: product.hr, en: product.en },
        priceGross: product.priceGross,
        basePriceGross: product.basePriceGross ?? null,
        basePriceDate:
          product.basePriceGross === undefined
            ? null
            : new Date(`${SEED_BASE_PRICE_DATE}T00:00:00Z`),
        sortOrder: product.index,
      };
      await tx.product.upsert({
        where: { id: SEED_IDS.product(product.index) },
        create: {
          id: SEED_IDS.product(product.index),
          venueId: SEED_IDS.venue,
          categoryId: SEED_IDS.categories[product.category],
          ...data,
        },
        update: data,
      });
      if (product.withMilk === true) {
        await tx.productModifierGroup.upsert({
          where: {
            productId_modifierGroupId: {
              productId: SEED_IDS.product(product.index),
              modifierGroupId: SEED_IDS.modifierGroups.milk,
            },
          },
          create: {
            venueId: SEED_IDS.venue,
            productId: SEED_IDS.product(product.index),
            modifierGroupId: SEED_IDS.modifierGroups.milk,
          },
          update: { deletedAt: null },
        });
      }
    }
  });

  return {
    venueId: SEED_IDS.venue,
    qrTokens: tableNumbers.map((tableNumber) => ({ tableNumber, token: devQrToken(tableNumber) })),
  };
}

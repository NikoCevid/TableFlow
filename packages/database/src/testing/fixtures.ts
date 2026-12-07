import { createHash, randomBytes } from 'node:crypto';
import { uuidv7 } from '@tableflow/shared';
import type pg from 'pg';

/** Anything that can run a query: a pool or a client inside a transaction. */
export type Queryable = Pick<pg.Pool, 'query'>;

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** A random, valid token hash (SHA-256 hex). */
export function randomTokenHash(): string {
  return sha256Hex(randomBytes(32).toString('base64url'));
}

export interface VenueFixture {
  readonly venueId: string;
  readonly ownerUserId: string;
  /** A second waiter (A-213: MANAGER is gone; was the manager). */
  readonly secondWaiterUserId: string;
  readonly waiterUserId: string;
  readonly ownerMemberId: string;
  readonly secondWaiterMemberId: string;
  readonly waiterMemberId: string;
  readonly tableId: string;
  readonly secondTableId: string;
  readonly qrCodeId: string;
  readonly secondQrCodeId: string;
  /** SHA-256 hex stored for the first table's ACTIVE QR code. */
  readonly qrTokenHash: string;
  readonly guestSessionId: string;
  /** SHA-256 hex stored for `guestSessionId`. */
  readonly guestSessionTokenHash: string;
  /** A session on the SECOND table. */
  readonly secondGuestSessionId: string;
  readonly categoryId: string;
  readonly productId: string;
  readonly secondProductId: string;
  readonly mediaAssetId: string;
  readonly modifierGroupId: string;
  readonly modifierId: string;
  readonly productPrice: number;
  readonly modifierPrice: number;
}

/**
 * A READY image, reached the only way the database allows: announced as a
 * PENDING upload, then processed. (No object exists in any storage for it.)
 */
export async function insertReadyMediaAsset(
  db: Queryable,
  venueId: string,
  id: string = uuidv7(),
): Promise<string> {
  await insertPendingMediaAsset(db, venueId, id);
  await db.query(
    `UPDATE media_assets
        SET status = 'READY', storage_key = $2, content_type = 'image/webp',
            size_bytes = 1024, width = 640, height = 480
      WHERE id = $1`,
    [id, `venues/${venueId}/media/${id}.webp`],
  );
  return id;
}

/** An announced upload that has not been processed. */
export async function insertPendingMediaAsset(
  db: Queryable,
  venueId: string,
  id: string = uuidv7(),
): Promise<string> {
  await db.query(
    `INSERT INTO media_assets (id, venue_id, storage_key, content_type, size_bytes)
     VALUES ($1, $2, $3, 'image/jpeg', 2048)`,
    [id, venueId, `uploads/venues/${venueId}/${id}`],
  );
  return id;
}

/**
 * Inserts one complete, valid venue graph. Run it on the OWNER pool: fixtures
 * are not subject to RLS.
 */
export async function createVenueFixture(db: Queryable, label: string): Promise<VenueFixture> {
  const f: VenueFixture = {
    venueId: uuidv7(),
    ownerUserId: uuidv7(),
    secondWaiterUserId: uuidv7(),
    waiterUserId: uuidv7(),
    ownerMemberId: uuidv7(),
    secondWaiterMemberId: uuidv7(),
    waiterMemberId: uuidv7(),
    tableId: uuidv7(),
    secondTableId: uuidv7(),
    qrCodeId: uuidv7(),
    secondQrCodeId: uuidv7(),
    qrTokenHash: randomTokenHash(),
    guestSessionId: uuidv7(),
    guestSessionTokenHash: randomTokenHash(),
    secondGuestSessionId: uuidv7(),
    categoryId: uuidv7(),
    productId: uuidv7(),
    secondProductId: uuidv7(),
    mediaAssetId: uuidv7(),
    modifierGroupId: uuidv7(),
    modifierId: uuidv7(),
    productPrice: 250,
    modifierPrice: 30,
  };
  const slug = label.toLowerCase().replace(/[^a-z0-9]/g, '');

  await db.query(`INSERT INTO venues (id, name) VALUES ($1, $2)`, [f.venueId, `Venue ${label}`]);

  await db.query(
    `INSERT INTO users (id, email, name) VALUES
       ($1, $4, 'Owner'), ($2, $5, 'Second Waiter'), ($3, $6, 'Waiter')`,
    [
      f.ownerUserId,
      f.secondWaiterUserId,
      f.waiterUserId,
      `owner-${slug}@example.test`,
      `waiter2-${slug}@example.test`,
      `waiter-${slug}@example.test`,
    ],
  );
  // Migration tests build this fixture on older schemas too: before A-213 B16
  // a membership had the single `role`, since its contract step only `roles`.
  const hasRoles = await db.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'venue_members' AND column_name = 'roles'`,
  );
  const [column, owner, waiter] =
    hasRoles.rowCount === 1
      ? ['roles', `'{OWNER}'`, `'{WAITER}'`]
      : ['role', `'OWNER'`, `'WAITER'`];
  await db.query(
    `INSERT INTO venue_members (id, venue_id, user_id, ${column}) VALUES
       ($1, $7, $4, ${owner}), ($2, $7, $5, ${waiter}), ($3, $7, $6, ${waiter})`,
    [
      f.ownerMemberId,
      f.secondWaiterMemberId,
      f.waiterMemberId,
      f.ownerUserId,
      f.secondWaiterUserId,
      f.waiterUserId,
      f.venueId,
    ],
  );

  await db.query(
    `INSERT INTO tables (id, venue_id, number, capacity) VALUES ($1, $3, '1', 4), ($2, $3, '2', 2)`,
    [f.tableId, f.secondTableId, f.venueId],
  );
  await db.query(
    `INSERT INTO qr_codes (id, venue_id, table_id, token_hash, token_prefix) VALUES
       ($1, $3, $4, $6, 'tok1abcd'), ($2, $3, $5, $7, 'tok2abcd')`,
    [
      f.qrCodeId,
      f.secondQrCodeId,
      f.venueId,
      f.tableId,
      f.secondTableId,
      f.qrTokenHash,
      randomTokenHash(),
    ],
  );
  await db.query(
    `INSERT INTO guest_sessions (id, venue_id, table_id, qr_code_id, token_hash, expires_at) VALUES
       ($1, $3, $4, $6, $8, now() + interval '3 hours'),
       ($2, $3, $5, $7, $9, now() + interval '3 hours')`,
    [
      f.guestSessionId,
      f.secondGuestSessionId,
      f.venueId,
      f.tableId,
      f.secondTableId,
      f.qrCodeId,
      f.secondQrCodeId,
      f.guestSessionTokenHash,
      randomTokenHash(),
    ],
  );

  await db.query(
    `INSERT INTO categories (id, venue_id, name_i18n) VALUES ($1, $2, '{"hr":"Kava"}')`,
    [f.categoryId, f.venueId],
  );
  await insertReadyMediaAsset(db, f.venueId, f.mediaAssetId);
  await db.query(
    `INSERT INTO products (id, venue_id, category_id, name_i18n, price_gross, image_id) VALUES
       ($1, $3, $4, '{"hr":"Espresso","en":"Espresso"}', $5, $6),
       ($2, $3, $4, '{"hr":"Cappuccino"}', 320, NULL)`,
    [f.productId, f.secondProductId, f.venueId, f.categoryId, f.productPrice, f.mediaAssetId],
  );
  await db.query(
    `INSERT INTO modifier_groups (id, venue_id, name_i18n, min_select, max_select)
     VALUES ($1, $2, '{"hr":"Mlijeko"}', 0, 1)`,
    [f.modifierGroupId, f.venueId],
  );
  await db.query(
    `INSERT INTO modifiers (id, venue_id, group_id, name_i18n, price_delta_gross)
     VALUES ($1, $2, $3, '{"hr":"Zobeno mlijeko"}', $4)`,
    [f.modifierId, f.venueId, f.modifierGroupId, f.modifierPrice],
  );
  await db.query(
    `INSERT INTO product_modifier_groups (venue_id, product_id, modifier_group_id) VALUES ($1, $2, $3)`,
    [f.venueId, f.productId, f.modifierGroupId],
  );

  return f;
}

export interface OrderOverrides {
  readonly id?: string;
  readonly venueId?: string;
  readonly tableId?: string;
  readonly guestSessionId?: string;
  readonly businessDate?: string;
  /** Defaults to next_order_number() for the venue and business date. */
  readonly number?: number;
  readonly status?: string;
  readonly version?: number;
  readonly currency?: string;
  readonly quantity?: number;
  readonly unitPrice?: number;
  /** Defaults to unitPrice * quantity. Override to probe the totals check. */
  readonly totalGross?: number;
  readonly productId?: string;
  readonly guestNote?: string | null;
  /** How long ago the order was placed (default: now). */
  readonly ageSeconds?: number;
}

export interface InsertedOrder {
  readonly orderId: string;
  readonly itemId: string;
  readonly number: number;
  readonly totalGross: number;
}

export const FIXTURE_BUSINESS_DATE = '2026-10-06';

/**
 * Inserts a PENDING order with one item in a SINGLE statement, so the
 * deferred totals check passes whether or not the caller is in a transaction.
 */
export async function insertOrder(
  db: Queryable,
  fixture: VenueFixture,
  overrides: OrderOverrides = {},
): Promise<InsertedOrder> {
  const orderId = overrides.id ?? uuidv7();
  const itemId = uuidv7();
  const venueId = overrides.venueId ?? fixture.venueId;
  const businessDate = overrides.businessDate ?? FIXTURE_BUSINESS_DATE;
  const quantity = overrides.quantity ?? 1;
  const unitPrice = overrides.unitPrice ?? fixture.productPrice;
  const lineTotal = unitPrice * quantity;
  const totalGross = overrides.totalGross ?? lineTotal;

  const result = await db.query<{ number: number }>(
    `WITH new_order AS (
       INSERT INTO orders (id, venue_id, table_id, guest_session_id, business_date, number,
                           status, version, currency, total_gross, guest_note, created_at)
       VALUES ($1, $2, $3, $4, $5::date,
               COALESCE($6::integer, next_order_number($2, $5::date)),
               $7::order_status, $8, $9, $10, $11, now() - make_interval(secs => $17))
       RETURNING id, number
     ), new_item AS (
       INSERT INTO order_items (id, venue_id, order_id, product_id, product_name_snapshot,
                                unit_price_gross, quantity, modifiers_total_gross, line_total_gross)
       SELECT $12, $2, new_order.id, $13, 'Espresso', $14, $15, 0, $16 FROM new_order
       RETURNING id
     )
     SELECT new_order.number FROM new_order, new_item`,
    [
      orderId,
      venueId,
      overrides.tableId ?? fixture.tableId,
      overrides.guestSessionId ?? fixture.guestSessionId,
      businessDate,
      overrides.number ?? null,
      overrides.status ?? 'PENDING',
      overrides.version ?? 0,
      overrides.currency ?? 'EUR',
      totalGross,
      overrides.guestNote ?? null,
      itemId,
      overrides.productId ?? fixture.productId,
      unitPrice,
      quantity,
      lineTotal,
      overrides.ageSeconds ?? 0,
    ],
  );
  const number = result.rows[0]?.number;
  if (number === undefined) throw new Error('insertOrder: no row returned');
  return { orderId, itemId, number, totalGross };
}

/**
 * Moves an order with a correct compare-and-swap, as the application does.
 * Returns the number of rows updated (0 = lost the race or wrong state).
 */
export async function transitionOrder(
  db: Queryable,
  orderId: string,
  from: string,
  to: string,
  expectedVersion: number,
  cancelReason: string | null = null,
  /** What the guest is told; every cancellation needs one (A-201 contract, TF018). */
  cancelReasonCode: string | null = to === 'CANCELLED' ? 'ASK_STAFF' : null,
): Promise<number> {
  const result = await db.query(
    `UPDATE orders
        SET status = $3::order_status, version = version + 1, cancel_reason = $5,
            cancel_reason_code = $6
      WHERE id = $1 AND status = $2::order_status AND version = $4`,
    [orderId, from, to, expectedVersion, cancelReason, cancelReasonCode],
  );
  return result.rowCount ?? 0;
}

/** A format-valid Argon2id PHC string (not a real password hash). */
export const FAKE_PASSWORD_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHRzb21lc2FsdA$' + 'A'.repeat(43);

/** A format-valid AES-256-GCM envelope (iv.ciphertext.tag in base64url), not a real secret. */
export const FAKE_ENCRYPTED_SECRET = `${'i'.repeat(16)}.${'c'.repeat(32)}.${'t'.repeat(22)}`;

export interface AuthFixture {
  readonly userId: string;
  readonly sessionId: string;
  /** SHA-256 hex stored for the session. */
  readonly sessionTokenHash: string;
  readonly factorId: string;
  readonly recoveryCodeId: string;
  readonly recoveryCodeHash: string;
  readonly resetTokenId: string;
  readonly resetTokenHash: string;
}

/** Gives a user credentials, one session, a confirmed TOTP factor, a recovery code and a reset token. */
export async function createAuthFixture(db: Queryable, userId: string): Promise<AuthFixture> {
  const f: AuthFixture = {
    userId,
    sessionId: uuidv7(),
    sessionTokenHash: randomTokenHash(),
    factorId: uuidv7(),
    recoveryCodeId: uuidv7(),
    recoveryCodeHash: randomTokenHash(),
    resetTokenId: uuidv7(),
    resetTokenHash: randomTokenHash(),
  };
  await db.query(`INSERT INTO user_credentials (user_id, password_hash) VALUES ($1, $2)`, [
    userId,
    FAKE_PASSWORD_HASH,
  ]);
  await db.query(
    `INSERT INTO user_sessions (id, user_id, token_hash, expires_at, absolute_expires_at)
     VALUES ($1, $2, $3, now() + interval '12 hours', now() + interval '7 days')`,
    [f.sessionId, userId, f.sessionTokenHash],
  );
  await db.query(
    `INSERT INTO mfa_factors (id, user_id, secret_encrypted, confirmed_at) VALUES ($1, $2, $3, now())`,
    [f.factorId, userId, FAKE_ENCRYPTED_SECRET],
  );
  await db.query(`INSERT INTO mfa_recovery_codes (id, user_id, code_hash) VALUES ($1, $2, $3)`, [
    f.recoveryCodeId,
    userId,
    f.recoveryCodeHash,
  ]);
  await db.query(
    `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at)
     VALUES ($1, $2, $3, now() + interval '60 minutes')`,
    [f.resetTokenId, userId, f.resetTokenHash],
  );
  // A-204: one security notification, waiting to be sent.
  await db.query(
    `INSERT INTO security_notifications (id, user_id, kind, device) VALUES ($1, $2, 'NEW_DEVICE', 'computer/chrome')`,
    [uuidv7(), userId],
  );
  return f;
}

import { Inject, Injectable } from '@nestjs/common';
import {
  type PrismaClient,
  type TenantContext,
  type TransactionClient,
  setTenantContext,
  withTenantContext,
} from '@tableflow/database';
import type { Role } from '@tableflow/types';
import { PRISMA } from '../../common/tokens.ts';

/** Row returned by auth_find_user_by_email(). */
export interface UserLoginRow {
  readonly user_id: string;
  readonly email: string;
  readonly name: string;
  readonly status: 'ACTIVE' | 'DISABLED';
  readonly is_platform_admin: boolean;
  readonly password_hash: string | null;
  readonly failed_attempts: number;
  readonly locked_until: Date | null;
}

/** Row returned by auth_resolve_session(). */
export interface SessionRow {
  readonly session_id: string;
  readonly user_id: string;
  readonly email: string;
  readonly name: string;
  readonly user_status: 'ACTIVE' | 'DISABLED';
  readonly user_deleted: boolean;
  readonly is_platform_admin: boolean;
  readonly created_at: Date;
  readonly last_seen_at: Date;
  readonly expires_at: Date;
  readonly absolute_expires_at: Date;
  readonly revoked_at: Date | null;
  readonly mfa_verified_at: Date | null;
  readonly role_requires_mfa: boolean;
  readonly mfa_enrolled: boolean;
}

/** Row returned by resolve_invitation(). */
export interface InvitationRow {
  readonly invitation_id: string;
  readonly venue_id: string;
  readonly venue_name: string;
  readonly venue_status: 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED';
  readonly email: string;
  readonly role: Role;
  readonly expires_at: Date;
  readonly accepted_at: Date | null;
  readonly revoked_at: Date | null;
}

/** Row returned by resolve_qr_token(). */
export interface QrTokenRow {
  readonly qr_code_id: string;
  readonly venue_id: string;
  readonly table_id: string;
  readonly qr_status: 'ACTIVE' | 'ROTATED' | 'REVOKED';
  readonly grace_until: Date | null;
  readonly table_active: boolean;
  readonly table_ordering_enabled: boolean;
  readonly table_deleted: boolean;
  readonly venue_status: 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED';
  readonly guest_session_ttl_minutes: number;
}

/** Row returned by resolve_guest_session(). */
/** A paired kitchen device's session (A-205 phase 2e); a revoked device has none. */
export interface DeviceSessionRow {
  readonly device_id: string;
  readonly venue_id: string;
  readonly name: string;
  readonly station: 'BAR' | 'KITCHEN';
  readonly session_expires_at: Date;
  readonly last_seen_at: Date | null;
  readonly venue_status: 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED';
  readonly venue_name: string;
  readonly venue_timezone: string;
}

export interface GuestSessionRow {
  readonly guest_session_id: string;
  readonly venue_id: string;
  readonly table_id: string;
  readonly qr_code_id: string;
  readonly session_status: 'ACTIVE' | 'EXPIRED' | 'REVOKED';
  readonly expires_at: Date;
  readonly last_seen_at: Date;
  readonly qr_status: 'ACTIVE' | 'ROTATED' | 'REVOKED';
  readonly qr_grace_until: Date | null;
  readonly table_active: boolean;
  readonly table_ordering_enabled: boolean;
  readonly table_deleted: boolean;
  readonly venue_status: 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED';
}

export interface PlatformVenueRow {
  readonly id: string;
  readonly name: string;
  readonly legal_name: string | null;
  readonly city: string | null;
  readonly status: 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED';
  readonly created_at: Date;
}

/** A venue in the platform's console (A-188): what setting it up needs, nothing of its business. */
export interface PlatformDirectoryRow extends PlatformVenueRow {
  readonly table_count: number;
  readonly has_published_plan: boolean;
}

export interface NewVenue {
  readonly id: string;
  readonly name: string;
  readonly legalName?: string | undefined;
  readonly oib?: string | undefined;
  readonly address?: string | undefined;
  readonly city?: string | undefined;
  readonly postalCode?: string | undefined;
  readonly contactEmail?: string | undefined;
  readonly contactPhone?: string | undefined;
}

/**
 * The ONLY way application code reaches the database.
 *
 *   db.run({ venueId, userId }, (tx) => ...)
 *
 * runs one transaction with the Row Level Security context set from the
 * authenticated principal. There is no bare Prisma call in domain code.
 *
 * The few lookups that must happen before a principal exists go through the
 * SECURITY DEFINER wrappers below; each takes an unguessable secret (or an
 * e-mail for login) and returns at most one row.
 */
@Injectable()
export class Db {
  constructor(@Inject(PRISMA) private readonly prisma: PrismaClient) {}

  run<T>(
    context: TenantContext,
    fn: (tx: TransactionClient) => Promise<T>,
    options: {
      /** Limit of the whole transaction (default: Prisma's 5 s). */
      readonly timeoutMs?: number;
      /** Give up waiting for any one lock after this long (SQLSTATE 55P03). */
      readonly lockTimeoutMs?: number;
    } = {},
  ): Promise<T> {
    const { lockTimeoutMs, ...transaction } = options;
    if (lockTimeoutMs === undefined)
      return withTenantContext(this.prisma, context, fn, transaction);
    return withTenantContext(
      this.prisma,
      context,
      async (tx) => {
        await tx.$queryRaw`SELECT set_config('lock_timeout', ${`${String(lockTimeoutMs)}ms`}, true)`;
        return fn(tx);
      },
      transaction,
    );
  }

  /**
   * A READ that assembles one answer from several queries and must not mix two
   * states of the database (REPEATABLE READ). Never used for writes: a write
   * in such a transaction can fail with a serialisation error.
   */
  snapshot<T>(context: TenantContext, fn: (tx: TransactionClient) => Promise<T>): Promise<T> {
    return withTenantContext(this.prisma, context, fn, { isolation: 'snapshot' });
  }

  /**
   * A transaction whose principal becomes known INSIDE it (password reset: the
   * token is consumed first). Starts with no context (nothing visible); the
   * callback narrows it with `setContext` once it knows who it acts for.
   */
  runLate<T>(
    fn: (
      tx: TransactionClient,
      setContext: (context: TenantContext) => Promise<void>,
    ) => Promise<T>,
  ): Promise<T> {
    return withTenantContext(this.prisma, {}, (tx) =>
      fn(tx, (context) => setTenantContext(tx, context)),
    );
  }

  async ping(): Promise<void> {
    await this.prisma.$queryRaw`SELECT 1`;
  }

  // ---- SECURITY DEFINER lookups (no tenant context) ------------------------

  async findUserByEmail(email: string): Promise<UserLoginRow | undefined> {
    const rows = await this.prisma.$queryRaw<
      UserLoginRow[]
    >`SELECT * FROM auth_find_user_by_email(${email})`;
    return rows[0];
  }

  async resolveSession(tokenHash: string): Promise<SessionRow | undefined> {
    const rows = await this.prisma.$queryRaw<
      SessionRow[]
    >`SELECT * FROM auth_resolve_session(${tokenHash})`;
    return rows[0];
  }

  async resolveInvitation(tokenHash: string): Promise<InvitationRow | undefined> {
    const rows = await this.prisma.$queryRaw<
      InvitationRow[]
    >`SELECT * FROM resolve_invitation(${tokenHash})`;
    return rows[0];
  }

  /** By the SHA-256 of a scanned QR token. */
  async resolveQrToken(tokenHash: string): Promise<QrTokenRow | undefined> {
    const rows = await this.prisma.$queryRaw<
      QrTokenRow[]
    >`SELECT * FROM resolve_qr_token(${tokenHash})`;
    return rows[0];
  }

  /** By the SHA-256 of a guest session cookie. */
  async resolveGuestSession(tokenHash: string): Promise<GuestSessionRow | undefined> {
    const rows = await this.prisma.$queryRaw<
      GuestSessionRow[]
    >`SELECT * FROM resolve_guest_session(${tokenHash})`;
    return rows[0];
  }

  /** By the SHA-256 of a kitchen device's cookie (A-205 phase 2e). */
  async resolveDeviceSession(tokenHash: string): Promise<DeviceSessionRow | undefined> {
    const rows = await this.prisma.$queryRaw<
      DeviceSessionRow[]
    >`SELECT * FROM device_resolve_session(${tokenHash})`;
    return rows[0];
  }

  /**
   * Consumes a pairing link once and gives its device the session
   * `sessionHash`, atomically (of two scans exactly one gets a row). No row:
   * unknown, used, expired, a revoked device or an inactive venue.
   */
  async consumeDevicePairing(
    tx: TransactionClient,
    tokenHash: string,
    sessionHash: string,
    now: Date,
    sessionExpiresAt: Date,
  ): Promise<{ readonly device_id: string; readonly venue_id: string } | undefined> {
    const rows = await tx.$queryRaw<{ device_id: string; venue_id: string }[]>`
      SELECT * FROM device_consume_pairing(${tokenHash}, ${sessionHash}, ${now}::timestamptz, ${sessionExpiresAt}::timestamptz)`;
    return rows[0];
  }

  // ---- SECURITY DEFINER writes (must run inside the caller's transaction) --

  /** Creates a user with credentials. Throws unique_violation (23505) for a known e-mail. */
  async createUser(
    tx: TransactionClient,
    user: { id: string; email: string; name: string; passwordHash: string },
  ): Promise<void> {
    await tx.$queryRaw`SELECT auth_create_user(${user.id}::uuid, ${user.email}, ${user.name}, ${user.passwordHash})`;
  }

  /** Atomically consumes a reset token; returns the user id or undefined. */
  async consumeResetToken(tx: TransactionClient, tokenHash: string): Promise<string | undefined> {
    const rows = await tx.$queryRaw<{ user_id: string | null }[]>`
      SELECT auth_consume_reset_token(${tokenHash}) AS user_id`;
    return rows[0]?.user_id ?? undefined;
  }

  /** Creates a venue. The database refuses unless the context user is a platform administrator. */
  async platformCreateVenue(tx: TransactionClient, venue: NewVenue): Promise<void> {
    await tx.$queryRaw`
      SELECT platform_create_venue(
        ${venue.id}::uuid, ${venue.name}, ${venue.legalName ?? null}, ${venue.oib ?? null},
        ${venue.address ?? null}, ${venue.city ?? null}, ${venue.postalCode ?? null},
        ${venue.contactEmail ?? null}, ${venue.contactPhone ?? null})`;
  }

  /** A-205: the type of the context's venue, platform administrators only. */
  async platformSetVenueType(
    tx: TransactionClient,
    venueId: string,
    venueType: string,
  ): Promise<void> {
    await tx.$queryRaw`SELECT platform_set_venue_type(${venueId}::uuid, ${venueType})`;
  }

  /** A-205: one feature of the context's venue on or off. Answers whether it changed. */
  async platformSetVenueFeature(
    tx: TransactionClient,
    venueId: string,
    feature: string,
    enabled: boolean,
  ): Promise<boolean> {
    const rows = await tx.$queryRaw<{ changed: boolean }[]>`
      SELECT platform_set_venue_feature(${venueId}::uuid, ${feature}, ${enabled}) AS changed`;
    return rows[0]?.changed === true;
  }

  async platformListVenues(
    tx: TransactionClient,
    limit: number,
    offset: number,
  ): Promise<PlatformVenueRow[]> {
    return tx.$queryRaw<
      PlatformVenueRow[]
    >`SELECT * FROM platform_list_venues(${limit}::integer, ${offset}::integer)`;
  }

  /**
   * A new login link for a member (A-189), through the one function that holds
   * the fence; older links retired and sessions ended. Answers the user's id.
   */
  async platformIssueLoginLink(
    tx: TransactionClient,
    link: {
      readonly venueId: string;
      readonly memberId: string;
      readonly tokenHash: string;
      readonly now: Date;
      readonly expiresAt: Date;
    },
  ): Promise<string> {
    const rows = await tx.$queryRaw<{ user_id: string }[]>`
      SELECT platform_issue_login_link(${link.venueId}::uuid, ${link.memberId}::uuid,
        ${link.tokenHash}::text, ${link.now}::timestamptz, ${link.expiresAt}::timestamptz) AS user_id`;
    const userId = rows[0]?.user_id;
    if (userId === undefined) throw new Error('platform_issue_login_link returned nothing');
    return userId;
  }

  /**
   * Turns the transaction's user's own second factor off (A-192), through the
   * one function allowed to delete it: never a platform administrator's.
   * Answers how many recovery codes went with it.
   */
  async disableOwnMfa(tx: TransactionClient): Promise<number> {
    const rows = await tx.$queryRaw<{ codes: number }[]>`SELECT auth_disable_mfa() AS codes`;
    return rows[0]?.codes ?? 0;
  }

  /** The console's list (A-188): a part of the name, live tables, a published plan. */
  async platformVenueDirectory(
    tx: TransactionClient,
    query: string | null,
    limit: number,
    offset: number,
  ): Promise<PlatformDirectoryRow[]> {
    return tx.$queryRaw<PlatformDirectoryRow[]>`
      SELECT * FROM platform_venue_directory(${query}::text, ${limit}::integer, ${offset}::integer)`;
  }

  /**
   * Names of the platform administrators who changed the current venue (A-188),
   * for its audit log. Read now, never copied into the log.
   */
  async auditPlatformActors(tx: TransactionClient): Promise<ReadonlyMap<string, string>> {
    const rows = await tx.$queryRaw<{ id: string; name: string }[]>`
      SELECT id, name FROM audit_platform_actors()`;
    return new Map(rows.map((row) => [row.id, row.name]));
  }
}

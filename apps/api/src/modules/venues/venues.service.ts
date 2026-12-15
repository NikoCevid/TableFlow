import { Inject, Injectable } from '@nestjs/common';
import {
  PLATFORM_LINK_TTL_DAYS,
  calendarDay,
  rolesHavePermission,
  uuidv7,
} from '@tableflow/shared';
import { DB_ERROR_CODES, sqlStateOf } from '@tableflow/database';
import {
  type CreateVenueInput,
  type UpdateVenueInput,
  type VenueBasePriceDateInput,
  type VenueSetupDto,
  VENUE_LEGAL_FIELDS,
} from '@tableflow/validation';
import type { Clock } from '../../common/clock.ts';
import { AppError } from '../../common/errors/app-error.ts';
import type { RequestMeta, SessionContext } from '../../common/http/request-context.ts';
import {
  type VenueActor,
  actorTypeOf,
  assertActorStillPermitted,
  assertPlatformActorStillAllowed,
} from '../../common/security/staff-access.ts';
import { generateOpaqueToken, sha256Hex } from '../../common/security/tokens.ts';
import { CLOCK } from '../../common/tokens.ts';
import { AuditService } from '../../infra/audit/audit.service.ts';
import { BackgroundTasks } from '../../infra/background-tasks.service.ts';
import { Db, type PlatformDirectoryRow } from '../../infra/db/db.service.ts';
import { Mailer } from '../../infra/email/mailer.service.ts';
import { appendOutboxEvent } from '../../infra/outbox/outbox.ts';
import { fromDay, toDay } from '../menu/base-price.ts';

const VENUE_SELECT = {
  id: true,
  name: true,
  legalName: true,
  oib: true,
  address: true,
  city: true,
  postalCode: true,
  country: true,
  timezone: true,
  currency: true,
  contactEmail: true,
  contactPhone: true,
  status: true,
  acceptanceMode: true,
  businessDayCutoffMinutes: true,
  guestSessionTtlMinutes: true,
  guestSessionIdleMinutes: true,
  unacknowledgedAlertSeconds: true,
  orderingEnabled: true,
  locationCheck: true,
  latitude: true,
  longitude: true,
  locationRadiusM: true,
  basePriceReferenceDate: true,
  version: true,
  createdAt: true,
  updatedAt: true,
} as const;

/** A venue as it is answered: the reference date is a calendar day, not an instant. */
function toVenueView<T extends { readonly basePriceReferenceDate: Date }>(row: T) {
  return { ...row, basePriceReferenceDate: toDay(row.basePriceReferenceDate) };
}

/** The location check of A-213 B15: the platform's alone, whoever else may edit settings. */
const LOCATION_FIELDS = ['locationCheck', 'latitude', 'longitude', 'locationRadiusM'] as const;

/** A venue as the platform administrator lists it: basic data only, nothing of its business. */
export interface PlatformVenueView {
  readonly id: string;
  readonly name: string;
  readonly legalName: string | null;
  readonly city: string | null;
  readonly status: 'ACTIVE' | 'SUSPENDED' | 'ARCHIVED';
  readonly createdAt: Date;
  readonly tableCount: number;
  readonly hasPublishedPlan: boolean;
}

@Injectable()
export class VenuesService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Mailer) private readonly mailer: Mailer,
    @Inject(BackgroundTasks) private readonly background: BackgroundTasks,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async get(principal: VenueActor) {
    const venue = await this.db.run(
      { venueId: principal.venueId, userId: principal.userId },
      (tx) => tx.venue.findUnique({ where: { id: principal.venueId }, select: VENUE_SELECT }),
    );
    if (venue === null) throw new AppError('NOT_FOUND');
    return toVenueView(venue);
  }

  /**
   * Updates venue settings. `legalName` and `oib` additionally need
   * `venue.update_legal` (OWNER only). The audit row holds exactly the fields
   * that changed, before and after.
   *
   * `expectedVersion` is the version the editor read (If-Match). If the venue
   * has changed since, nothing is written: VERSION_CONFLICT.
   */
  async update(
    principal: VenueActor,
    input: UpdateVenueInput,
    expectedVersion: number,
    meta: RequestMeta,
  ) {
    const changesLegal = VENUE_LEGAL_FIELDS.some((field) => input[field] !== undefined);

    return this.db.run({ venueId: principal.venueId, userId: principal.userId }, async (tx) => {
      // Row lock: the before-image and the update cannot interleave with another
      // editor, and membership changes of this venue are serialised with it.
      await tx.$queryRaw`SELECT 1 FROM venues WHERE id = ${principal.venueId}::uuid FOR UPDATE`;
      if ('platform' in principal) {
        // The platform sets venues up, legal data included (A-188); never a member.
        await assertPlatformActorStillAllowed(tx, principal);
      } else {
        // The roles as they are now, not as they were when the request was authorised.
        const actor = await tx.venueMember.findFirst({
          where: {
            id: principal.memberId,
            venueId: principal.venueId,
            status: 'ACTIVE',
            deletedAt: null,
          },
          select: { roles: true },
        });
        if (actor === null || !rolesHavePermission(actor.roles, 'venue.update'))
          throw new AppError('FORBIDDEN');
        if (changesLegal && !rolesHavePermission(actor.roles, 'venue.update_legal')) {
          throw new AppError('FORBIDDEN', {
            details: { required_permission: 'venue.update_legal' },
          });
        }
      }
      const before = await tx.venue.findUnique({
        where: { id: principal.venueId },
        select: VENUE_SELECT,
      });
      if (before === null) throw new AppError('NOT_FOUND');
      // Checked under the row lock, after authorisation: someone who may not
      // edit the venue does not learn its version from this answer.
      if (before.version !== expectedVersion) {
        throw new AppError('VERSION_CONFLICT', { details: { current_version: before.version } });
      }

      // A key that is present but undefined (not reachable from JSON) is not a change.
      const changed = Object.entries(input).filter(
        ([field, value]) =>
          (value as unknown) !== undefined && before[field as keyof typeof before] !== value,
      );
      if (changed.length === 0) return toVenueView(before);

      // A-213 B15: only the platform turns the location check on or moves the
      // venue's position, even if a role ever gets `venue.update`.
      const changesLocation = changed.some(([field]) =>
        (LOCATION_FIELDS as readonly string[]).includes(field),
      );
      if (changesLocation && !('platform' in principal)) {
        throw new AppError('FORBIDDEN', { details: { reason: 'platform_only' } });
      }
      // The check needs a position: both coordinates, and on only with them.
      const merged = { ...before, ...Object.fromEntries(changed) };
      if ((merged.latitude === null) !== (merged.longitude === null)) {
        throw new AppError('VALIDATION_FAILED', {
          details: {
            issues: [
              { path: merged.latitude === null ? 'latitude' : 'longitude', message: 'required' },
            ],
          },
        });
      }
      if (merged.locationCheck && merged.latitude === null) {
        throw new AppError('VALIDATION_FAILED', {
          details: { issues: [{ path: 'locationCheck', message: 'needs_position' }] },
        });
      }

      const data = Object.fromEntries(changed) as UpdateVenueInput;
      const after = await tx.venue.update({
        where: { id: principal.venueId },
        data: { ...data, version: { increment: 1 } },
        select: VENUE_SELECT,
      });
      await this.audit.record(tx, {
        venueId: principal.venueId,
        actorType: actorTypeOf(principal),
        actorUserId: principal.userId,
        action: changesLegal ? 'venue.legal_updated' : 'venue.updated',
        entityType: 'venue',
        entityId: principal.venueId,
        before: Object.fromEntries(
          changed.map(([field]) => [field, before[field as keyof typeof before]]),
        ),
        after: Object.fromEntries(changed),
        meta,
      });
      return toVenueView(after);
    });
  }

  /**
   * Stops or resumes QR ordering for the whole venue (A-213): the owner and the
   * waiters, never the platform. Asking for the state the venue is already in
   * answers it unchanged and writes nothing, even with an old ETag (two people
   * pressing it at once is not an error). Audited; every board and every guest
   * of the venue is told (`venue.ordering_changed`).
   */
  async setOrdering(
    principal: VenueActor,
    orderingEnabled: boolean,
    expectedVersion: number,
    meta: RequestMeta,
  ) {
    return this.db.run({ venueId: principal.venueId, userId: principal.userId }, async (tx) => {
      // The venue row first (lock order), with the actor's membership checked under it.
      await assertActorStillPermitted(tx, principal, 'venue.ordering', 'exclusive');
      const before = await tx.venue.findUnique({
        where: { id: principal.venueId },
        select: VENUE_SELECT,
      });
      if (before === null) throw new AppError('NOT_FOUND');
      if (before.orderingEnabled === orderingEnabled) return toVenueView(before);
      if (before.version !== expectedVersion) {
        throw new AppError('VERSION_CONFLICT', { details: { current_version: before.version } });
      }
      const after = await tx.venue.update({
        where: { id: principal.venueId },
        data: { orderingEnabled, version: { increment: 1 } },
        select: VENUE_SELECT,
      });
      await this.audit.record(tx, {
        venueId: principal.venueId,
        actorType: actorTypeOf(principal),
        actorUserId: principal.userId,
        action: 'venue.ordering_changed',
        entityType: 'venue',
        entityId: principal.venueId,
        before: { orderingEnabled: before.orderingEnabled },
        after: { orderingEnabled },
        meta,
      });
      // Last in the transaction: the venue's event counter is its most contended row.
      await appendOutboxEvent(tx, {
        venueId: principal.venueId,
        type: 'venue.ordering_changed',
        aggregateType: 'venue',
        aggregateId: principal.venueId,
        payload: { version: after.version },
        createdAt: this.clock.now(),
      });
      return toVenueView(after);
    });
  }

  /**
   * The reference date of the venue's base prices (A-225): the owner and the
   * platform, and nothing else of the settings. It rewrites no product: every
   * base price keeps the date it has, and the pages list the ones that differ.
   * The same date again changes nothing and writes nothing.
   */
  async setBasePriceDate(
    principal: VenueActor,
    input: VenueBasePriceDateInput,
    expectedVersion: number,
    meta: RequestMeta,
  ) {
    const next = input.basePriceReferenceDate;
    return this.db.run({ venueId: principal.venueId, userId: principal.userId }, async (tx) => {
      await assertActorStillPermitted(tx, principal, 'menu.base_price', 'exclusive');
      const row = await tx.venue.findUnique({
        where: { id: principal.venueId },
        select: VENUE_SELECT,
      });
      if (row === null) throw new AppError('NOT_FOUND');
      const before = toVenueView(row);
      if (before.basePriceReferenceDate === next) return before;
      if (before.version !== expectedVersion) {
        throw new AppError('VERSION_CONFLICT', { details: { current_version: before.version } });
      }
      if (next > calendarDay(this.clock.now(), before.timezone)) {
        throw new AppError('VALIDATION_FAILED', {
          details: { issues: [{ path: 'basePriceReferenceDate', message: 'in_future' }] },
        });
      }
      const after = await tx.venue.update({
        where: { id: principal.venueId },
        data: { basePriceReferenceDate: fromDay(next), version: { increment: 1 } },
        select: VENUE_SELECT,
      });
      await this.audit.record(tx, {
        venueId: principal.venueId,
        actorType: actorTypeOf(principal),
        actorUserId: principal.userId,
        action: 'venue.base_price_date_changed',
        entityType: 'venue',
        entityId: principal.venueId,
        before: { basePriceReferenceDate: before.basePriceReferenceDate },
        after: { basePriceReferenceDate: next },
        meta,
      });
      return toVenueView(after);
    });
  }

  /**
   * Platform administrator: creates a venue (through the SECURITY DEFINER
   * function, the only way a venue can be created) and invites its first owner,
   * in ONE transaction.
   */
  /**
   * Opens a venue and invites its first owner (A-189, A-190): the invitation
   * lasts 24 hours and its link comes back once (mailed only when asked and the
   * mail is set up). The same venue sent again (the same `id`, after a lost
   * answer or a second click) makes no second venue and no second pending
   * invitation: the owner's invitation is replaced and its new link answered.
   */
  async createAsPlatformAdmin(session: SessionContext, input: CreateVenueInput, meta: RequestMeta) {
    const venueId = input.id ?? uuidv7();
    const { ownerEmail, sendEmail, id: _id, ...venue } = input;
    // A-195: a platform administrator never becomes a member, so never a first
    // owner. Said at once, at the field: the platform administrator typed it.
    const owner = await this.db.findUserByEmail(ownerEmail);
    if (owner?.is_platform_admin === true) {
      throw new AppError('VALIDATION_FAILED', {
        details: { issues: [{ path: 'ownerEmail', message: 'platform_admin_email' }] },
      });
    }
    try {
      return await this.openVenue(session, venueId, ownerEmail, venue, sendEmail === true, meta);
    } catch (error) {
      // The same venue at the same moment: the other request made it, this one
      // goes on as a repeat.
      if (input.id === undefined || sqlStateOf(error) !== DB_ERROR_CODES.UNIQUE_VIOLATION) {
        throw error;
      }
      return this.openVenue(session, venueId, ownerEmail, venue, sendEmail === true, meta);
    }
  }

  private async openVenue(
    session: SessionContext,
    venueId: string,
    ownerEmail: string,
    venue: Omit<CreateVenueInput, 'ownerEmail' | 'sendEmail' | 'id'>,
    sendEmail: boolean,
    meta: RequestMeta,
  ) {
    const invitationId = uuidv7();
    const token = generateOpaqueToken();
    const now = this.clock.now();
    const expiresAt = new Date(now.getTime() + PLATFORM_LINK_TTL_DAYS * 86_400_000);

    await this.db.run({ venueId, userId: session.userId }, async (tx) => {
      const existing = await tx.venue.findUnique({
        where: { id: venueId },
        select: { name: true },
      });
      if (existing === null) {
        await this.db.platformCreateVenue(tx, { id: venueId, ...venue });
        await this.audit.record(tx, {
          venueId,
          actorType: 'PLATFORM',
          actorUserId: session.userId,
          action: 'venue.created',
          entityType: 'venue',
          entityId: venueId,
          after: { name: venue.name, owner_invitation_id: invitationId },
          meta,
        });
      } else if (existing.name !== venue.name) {
        // Another venue already has this id: not a repeat.
        throw new AppError('CONFLICT', { details: { reason: 'venue_id_taken' } });
      } else {
        // A repeat: the venue stays, the owner's pending invitation is replaced.
        await tx.$queryRaw`SELECT 1 FROM venues WHERE id = ${venueId}::uuid FOR UPDATE`;
        await tx.venueInvitation.updateMany({
          where: { venueId, email: ownerEmail, acceptedAt: null, revokedAt: null },
          data: { revokedAt: now },
        });
      }
      await tx.venueInvitation.createMany({
        data: [
          {
            id: invitationId,
            venueId,
            email: ownerEmail,
            roles: ['OWNER'],
            tokenHash: sha256Hex(token),
            invitedByUserId: session.userId,
            createdAt: now,
            expiresAt,
          },
        ],
      });
      await this.audit.record(tx, {
        venueId,
        actorType: 'PLATFORM',
        actorUserId: session.userId,
        action: 'invitation.created',
        entityType: 'venue_invitation',
        entityId: invitationId,
        after: { roles: ['OWNER'] },
        meta,
      });
    });

    const mail = sendEmail && this.mailer.delivers;
    if (mail) {
      this.background.run('owner_invitation_email', () =>
        this.mailer.sendInvitation(ownerEmail, token, venue.name, 'platform'),
      );
    }
    return {
      id: venueId,
      name: venue.name,
      ownerInvitation: { id: invitationId, email: ownerEmail, expiresAt },
      setupLink: { url: this.mailer.invitationLink(token), expiresAt, emailed: mail },
    };
  }

  async listAsPlatformAdmin(
    session: SessionContext,
    query: { readonly limit: number; readonly offset: number; readonly q?: string | undefined },
  ): Promise<PlatformVenueView[]> {
    const rows = await this.db.run({ userId: session.userId }, (tx) =>
      this.db.platformVenueDirectory(tx, query.q ?? null, query.limit, query.offset),
    );
    return rows.map((row: PlatformDirectoryRow) => ({
      id: row.id,
      name: row.name,
      legalName: row.legal_name,
      city: row.city,
      status: row.status,
      createdAt: row.created_at,
      tableCount: row.table_count,
      hasPublishedPlan: row.has_published_plan,
    }));
  }

  /**
   * What the venue has for being set up (A-188): counts, and the last change the
   * PLATFORM made, read from the venue's audit log for PLATFORM entries only.
   * Nothing about orders or guests.
   */
  async setup(actor: VenueActor): Promise<VenueSetupDto> {
    const venueId = actor.venueId;
    return this.db.snapshot({ venueId, userId: actor.userId }, async (tx) => {
      const live = { venueId, deletedAt: null };
      const [
        categories,
        products,
        soldOut,
        unpriced,
        modifierGroups,
        tables,
        withCode,
        [untranslated],
      ] = await Promise.all([
        tx.category.count({ where: live }),
        tx.product.count({ where: live }),
        tx.product.count({ where: { ...live, available: false } }),
        // A-194: products without a price (from the catalogue or a copy without prices).
        tx.product.count({ where: { ...live, priceGross: 0 } }),
        tx.modifierGroup.count({ where: live }),
        tx.table.count({ where: live }),
        tx.table.count({ where: { ...live, qrCodes: { some: { status: 'ACTIVE' } } } }),
        tx.$queryRaw<{ count: number }[]>`
            SELECT count(*)::int AS count FROM products
             WHERE venue_id = ${venueId}::uuid AND deleted_at IS NULL AND name_i18n -> 'en' IS NULL`,
      ]);
      const plans = await tx.floorPlan.findMany({
        where: live,
        select: { publishedNumber: true, state: true },
      });
      // A member with two roles counts under each (A-213 B16).
      const activeMember = { ...live, status: 'ACTIVE' as const };
      const [owners, waiters] = await Promise.all([
        tx.venueMember.count({ where: { ...activeMember, roles: { has: 'OWNER' } } }),
        tx.venueMember.count({ where: { ...activeMember, roles: { has: 'WAITER' } } }),
      ]);
      const pendingInvitations = await tx.venueInvitation.count({
        where: { venueId, acceptedAt: null, revokedAt: null, expiresAt: { gt: this.clock.now() } },
      });
      const last = await tx.auditLog.findFirst({
        where: { venueId, actorType: 'PLATFORM' },
        orderBy: { id: 'desc' },
        select: { createdAt: true, action: true, entityType: true, actorUserId: true },
      });
      const names =
        last === null ? new Map<string, string>() : await this.db.auditPlatformActors(tx);
      return {
        menu: {
          categories,
          products,
          soldOut,
          unpriced,
          withoutEnglish: untranslated?.count ?? 0,
          modifierGroups,
        },
        tables: { total: tables, withCode },
        floorPlans: {
          total: plans.length,
          published: plans.filter((plan) => plan.publishedNumber !== null).length,
          drafts: plans.filter((plan) => plan.state === 'UNLOCKED').length,
        },
        staff: {
          OWNER: owners,
          WAITER: waiters,
          pendingInvitations,
        },
        lastPlatformChange:
          last === null
            ? null
            : {
                at: last.createdAt.toISOString(),
                action: last.action,
                entityType: last.entityType,
                actorName: last.actorUserId === null ? null : (names.get(last.actorUserId) ?? null),
              },
      };
    });
  }
}

import { Inject, Injectable } from '@nestjs/common';
import {
  FEATURES_WITH_ORDER_STATE,
  FEATURE_REQUIRES,
  FEATURE_STATUS,
  appliedByProfile,
  PLATFORM_LINK_TTL_HOURS,
  type VenueFeature,
  type VenueType,
  hasPermission,
  isVenueFeature,
  missingRequirements,
  profileChanges,
  profileOf,
  sortFeatures,
  uuidv7,
} from '@tableflow/shared';
import { DB_ERROR_CODES, type TransactionClient, sqlStateOf } from '@tableflow/database';
import {
  type CreateVenueInput,
  type UpdateVenueInput,
  type VenueSetupDto,
  VENUE_LEGAL_FIELDS,
} from '@tableflow/validation';
import type { Clock } from '../../common/clock.ts';
import { AppError } from '../../common/errors/app-error.ts';
import type { RequestMeta, SessionContext } from '../../common/http/request-context.ts';
import {
  type PlatformVenueActor,
  type VenueActor,
  actorTypeOf,
  assertPlatformActorStillAllowed,
} from '../../common/security/staff-access.ts';
import { generateOpaqueToken, sha256Hex } from '../../common/security/tokens.ts';
import { CLOCK } from '../../common/tokens.ts';
import { AuditService } from '../../infra/audit/audit.service.ts';
import { BackgroundTasks } from '../../infra/background-tasks.service.ts';
import { Db, type PlatformDirectoryRow } from '../../infra/db/db.service.ts';
import { Mailer } from '../../infra/email/mailer.service.ts';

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
  unacknowledgedAlertSeconds: true,
  orderingEnabled: true,
  venueType: true,
  features: { select: { feature: true } },
  version: true,
  createdAt: true,
  updatedAt: true,
} as const;

interface VenueRow {
  readonly features: readonly { readonly feature: string }[];
}

/** The venue as the API answers it: its features as a list, in catalogue order. */
function toView<T extends VenueRow>(row: T): Omit<T, 'features'> & { features: VenueFeature[] } {
  return {
    ...row,
    features: sortFeatures(row.features.map((f) => f.feature).filter(isVenueFeature)),
  };
}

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
    return toView(venue);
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
        // The role as it is now, not as it was when the request was authorised.
        const actor = await tx.venueMember.findFirst({
          where: {
            id: principal.memberId,
            venueId: principal.venueId,
            status: 'ACTIVE',
            deletedAt: null,
          },
          select: { role: true },
        });
        if (actor === null || !hasPermission(actor.role, 'venue.update'))
          throw new AppError('FORBIDDEN');
        if (changesLegal && !hasPermission(actor.role, 'venue.update_legal')) {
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
      if (changed.length === 0) return toView(before);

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
      return toView(after);
    });
  }

  /**
   * Turns one feature of the venue on or off (A-205). The platform only (the
   * permission `venue.features` belongs to no role). Refused while it would
   * leave a feature without one it requires, and, for a feature that decides
   * how orders move, while the venue has an order in play. The audit entry
   * holds the features before and after.
   */
  async setFeature(
    actor: VenueActor,
    feature: VenueFeature,
    enabled: boolean,
    expectedVersion: number,
    meta: RequestMeta,
  ) {
    const platform = this.platformOnly(actor);
    return this.db.run({ venueId: platform.venueId, userId: platform.userId }, async (tx) => {
      const before = await this.lockedForPlatform(tx, platform, expectedVersion);
      const current = new Set(before.features);
      if (current.has(feature) === enabled) return before;
      if (enabled) {
        // A-205 phase 2: a planned feature is never turned on. Its code may
        // already read it (the kitchen flow does from 2a); it is turned on
        // per venue once it is available.
        if (FEATURE_STATUS[feature] === 'planned') {
          throw new AppError('CONFLICT', { details: { reason: 'feature_planned' } });
        }
        const missing = FEATURE_REQUIRES[feature].filter((required) => !current.has(required));
        if (missing.length > 0) {
          throw new AppError('CONFLICT', {
            details: { reason: 'feature_requires', requires: missing },
          });
        }
      } else {
        const dependents = before.features.filter((other) =>
          FEATURE_REQUIRES[other].includes(feature),
        );
        if (dependents.length > 0) {
          throw new AppError('CONFLICT', {
            details: { reason: 'feature_required_by', required_by: dependents },
          });
        }
        await this.assertNoOrdersInPlay(tx, platform.venueId, [feature]);
      }
      await this.db.platformSetVenueFeature(tx, platform.venueId, feature, enabled);
      const after = await this.bumped(tx, platform.venueId);
      await this.audit.record(tx, {
        venueId: platform.venueId,
        actorType: 'PLATFORM',
        actorUserId: platform.userId,
        action: enabled ? 'venue.feature_enabled' : 'venue.feature_disabled',
        entityType: 'venue',
        entityId: platform.venueId,
        before: { features: before.features },
        after: { features: after.features, feature },
        meta,
      });
      return after;
    });
  }

  /**
   * Changes the venue's type (A-205). Alone it changes the name and texts
   * only; with `applyProfile` the features become the new type's profile, all
   * or nothing, under the rules of turning each one off. Default settings are
   * never rewritten: they are the venue's own since it was created.
   */
  async setType(
    actor: VenueActor,
    venueType: VenueType,
    applyProfile: boolean,
    expectedVersion: number,
    meta: RequestMeta,
  ) {
    const platform = this.platformOnly(actor);
    return this.db.run({ venueId: platform.venueId, userId: platform.userId }, async (tx) => {
      const before = await this.lockedForPlatform(tx, platform, expectedVersion);
      const all = applyProfile
        ? profileChanges(before.features, venueType)
        : { enable: [], disable: [] };
      // Only what is available is turned on (A-205 phase 2), and never the
      // kitchen's features: the platform turns those on itself (phase 2e).
      const changes = {
        enable: all.enable.filter(appliedByProfile),
        disable: all.disable,
      };
      if (
        before.venueType === venueType &&
        changes.enable.length === 0 &&
        changes.disable.length === 0
      ) {
        return before;
      }
      await this.assertNoOrdersInPlay(tx, platform.venueId, changes.disable);
      await this.db.platformSetVenueType(tx, platform.venueId, venueType);
      // Off first, then on: the profile is a valid set, and so is every step.
      for (const feature of [...changes.disable].reverse()) {
        await this.db.platformSetVenueFeature(tx, platform.venueId, feature, false);
      }
      for (const feature of changes.enable) {
        await this.db.platformSetVenueFeature(tx, platform.venueId, feature, true);
      }
      const after = await this.bumped(tx, platform.venueId);
      await this.audit.record(tx, {
        venueId: platform.venueId,
        actorType: 'PLATFORM',
        actorUserId: platform.userId,
        action: 'venue.type_changed',
        entityType: 'venue',
        entityId: platform.venueId,
        before: { venue_type: before.venueType, features: before.features },
        after: {
          venue_type: after.venueType,
          features: after.features,
          apply_profile: applyProfile,
        },
        meta,
      });
      return after;
    });
  }

  private platformOnly(actor: VenueActor): PlatformVenueActor {
    // No role holds `venue.features`; this is the second line, not the first.
    if (!('platform' in actor)) throw new AppError('FORBIDDEN');
    return actor;
  }

  /** The venue, locked, for a platform change that read `expectedVersion`. */
  private async lockedForPlatform(
    tx: TransactionClient,
    actor: PlatformVenueActor,
    expectedVersion: number,
  ) {
    await assertPlatformActorStillAllowed(tx, actor, 'exclusive');
    const row = await tx.venue.findUnique({ where: { id: actor.venueId }, select: VENUE_SELECT });
    if (row === null) throw new AppError('NOT_FOUND');
    if (row.version !== expectedVersion) {
      throw new AppError('VERSION_CONFLICT', { details: { current_version: row.version } });
    }
    return toView(row);
  }

  /** Raises the venue's version (its ETag covers type and features) and answers it. */
  private async bumped(tx: TransactionClient, venueId: string) {
    const row = await tx.venue.update({
      where: { id: venueId },
      data: { version: { increment: 1 } },
      select: VENUE_SELECT,
    });
    const view = toView(row);
    if (missingRequirements(view.features).length > 0) {
      // Unreachable by the rules above; never commit an invalid set.
      throw new AppError('CONFLICT', { details: { reason: 'feature_requires' } });
    }
    return view;
  }

  /**
   * Turning off a feature that decides how orders move waits until no order
   * made with it is unfinished (A-205 phase 2: the per-order snapshot). The
   * answer says why, never how many: the platform does not see a venue's
   * orders (A-188).
   */
  private async assertNoOrdersInPlay(
    tx: TransactionClient,
    venueId: string,
    turningOff: readonly VenueFeature[],
  ): Promise<void> {
    if (!turningOff.some((feature) => FEATURES_WITH_ORDER_STATE.includes(feature))) return;
    const open = await tx.order.findFirst({
      where: { venueId, kitchenFlow: true, status: { notIn: ['DELIVERED', 'CANCELLED'] } },
      select: { id: true },
    });
    if (open !== null) throw new AppError('CONFLICT', { details: { reason: 'open_orders' } });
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
    const { ownerEmail, sendEmail, id: _id, venueType, ...venue } = input;
    // A-195: a platform administrator never becomes a member, so never a first
    // owner. Said at once, at the field: the platform administrator typed it.
    const owner = await this.db.findUserByEmail(ownerEmail);
    if (owner?.is_platform_admin === true) {
      throw new AppError('VALIDATION_FAILED', {
        details: { issues: [{ path: 'ownerEmail', message: 'platform_admin_email' }] },
      });
    }
    try {
      return await this.openVenue(
        session,
        venueId,
        ownerEmail,
        venue,
        venueType ?? 'CAFE_BAR',
        sendEmail === true,
        meta,
      );
    } catch (error) {
      // The same venue at the same moment: the other request made it, this one
      // goes on as a repeat.
      if (input.id === undefined || sqlStateOf(error) !== DB_ERROR_CODES.UNIQUE_VIOLATION) {
        throw error;
      }
      return this.openVenue(
        session,
        venueId,
        ownerEmail,
        venue,
        venueType ?? 'CAFE_BAR',
        sendEmail === true,
        meta,
      );
    }
  }

  private async openVenue(
    session: SessionContext,
    venueId: string,
    ownerEmail: string,
    venue: Omit<CreateVenueInput, 'ownerEmail' | 'sendEmail' | 'id' | 'venueType'>,
    venueType: VenueType,
    sendEmail: boolean,
    meta: RequestMeta,
  ) {
    const invitationId = uuidv7();
    const token = generateOpaqueToken();
    const now = this.clock.now();
    const expiresAt = new Date(now.getTime() + PLATFORM_LINK_TTL_HOURS * 3_600_000);

    await this.db.run({ venueId, userId: session.userId }, async (tx) => {
      const existing = await tx.venue.findUnique({
        where: { id: venueId },
        select: { name: true },
      });
      if (existing === null) {
        await this.db.platformCreateVenue(tx, { id: venueId, ...venue });
        // A-205: the type's profile, applied once: its features and defaults.
        const profile = profileOf(venueType);
        // Only what is available (A-205 phase 2): a planned feature waits, and
        // the kitchen's features are the platform's own call (phase 2e).
        const features = profile.features.filter(appliedByProfile);
        await this.db.platformSetVenueType(tx, venueId, venueType);
        for (const feature of features) {
          await this.db.platformSetVenueFeature(tx, venueId, feature, true);
        }
        await tx.venue.update({ where: { id: venueId }, data: { ...profile.defaults } });
        await this.audit.record(tx, {
          venueId,
          actorType: 'PLATFORM',
          actorUserId: session.userId,
          action: 'venue.created',
          entityType: 'venue',
          entityId: venueId,
          after: {
            name: venue.name,
            owner_invitation_id: invitationId,
            venue_type: venueType,
            features: [...features],
          },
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
            role: 'OWNER',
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
        after: { role: 'OWNER' },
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
      const [categories, products, soldOut, unpriced, modifierGroups, tables, withCode] =
        await Promise.all([
          tx.category.count({ where: live }),
          tx.product.count({ where: live }),
          tx.product.count({ where: { ...live, available: false } }),
          // A-194: products without a price (from the catalogue or a copy without prices).
          tx.product.count({ where: { ...live, priceGross: 0 } }),
          tx.modifierGroup.count({ where: live }),
          tx.table.count({ where: live }),
          tx.table.count({ where: { ...live, qrCodes: { some: { status: 'ACTIVE' } } } }),
        ]);
      const plans = await tx.floorPlan.findMany({
        where: live,
        select: { publishedNumber: true, state: true },
      });
      const members = await tx.venueMember.groupBy({
        by: ['role'],
        where: { ...live, status: 'ACTIVE' },
        _count: { _all: true },
      });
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
      const byRole = (role: 'OWNER' | 'MANAGER' | 'WAITER' | 'KITCHEN') =>
        members.find((row) => row.role === role)?._count._all ?? 0;
      return {
        menu: { categories, products, soldOut, unpriced, modifierGroups },
        tables: { total: tables, withCode },
        floorPlans: {
          total: plans.length,
          published: plans.filter((plan) => plan.publishedNumber !== null).length,
          drafts: plans.filter((plan) => plan.state === 'UNLOCKED').length,
        },
        staff: {
          OWNER: byRole('OWNER'),
          MANAGER: byRole('MANAGER'),
          WAITER: byRole('WAITER'),
          KITCHEN: byRole('KITCHEN'),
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

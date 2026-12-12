import { Inject, Injectable } from '@nestjs/common';
import { IMPORTANT_AUDIT_ACTIONS } from '@tableflow/shared';
import type { AuditEntry, AuditPage, AuditQuery } from '@tableflow/validation';
import type { StaffPrincipal } from '../../common/http/request-context.ts';
import { Db } from '../../infra/db/db.service.ts';

/**
 * The venue's audit log, newest first. Never returns the IP hash, the user
 * agent or a guest session id: who did what, to what, and the before/after
 * the audit entry recorded (which never holds secrets).
 */
@Injectable()
export class AuditLogService {
  constructor(@Inject(Db) private readonly db: Db) {}

  list(principal: StaffPrincipal, query: AuditQuery): Promise<AuditPage> {
    const venueId = principal.venueId;
    return this.db.snapshot({ venueId, userId: principal.userId }, async (tx) => {
      // Local days of the venue, converted by the database (time zones, DST).
      let createdAt: { gte?: Date; lt?: Date } | undefined;
      if (query.from !== undefined || query.to !== undefined) {
        const venue = await tx.venue.findUniqueOrThrow({
          where: { id: venueId },
          select: { timezone: true },
        });
        const [bounds] = await tx.$queryRaw<{ start: Date | null; end: Date | null }[]>`
          SELECT (${query.from ?? null}::date)::timestamp AT TIME ZONE ${venue.timezone} AS start,
                 ((${query.to ?? null}::date) + 1)::timestamp AT TIME ZONE ${venue.timezone} AS end`;
        const start = bounds?.start ?? null;
        const end = bounds?.end ?? null;
        createdAt = {
          ...(start === null ? {} : { gte: start }),
          ...(end === null ? {} : { lt: end }),
        };
      }
      const action = query.action;
      const rows = await tx.auditLog.findMany({
        where: {
          venueId,
          AND: [
            action === undefined
              ? {}
              : action.includes('.')
                ? { action }
                : { action: { startsWith: `${action}.` } },
            // A-223, 5: "Važno", the owner's default.
            query.scope === 'important' ? { action: { in: [...IMPORTANT_AUDIT_ACTIONS] } } : {},
          ],
          ...(query.entityType === undefined ? {} : { entityType: query.entityType }),
          ...(createdAt === undefined ? {} : { createdAt }),
          ...(query.cursor === undefined ? {} : { id: { lt: query.cursor } }),
        },
        // UUIDv7: newest first.
        orderBy: { id: 'desc' },
        take: query.limit + 1,
        select: {
          id: true,
          createdAt: true,
          action: true,
          entityType: true,
          entityId: true,
          actorType: true,
          before: true,
          after: true,
          requestId: true,
          actorUserId: true,
          actorUser: { select: { id: true, name: true } },
        },
      });
      const items = rows.slice(0, query.limit);
      // A platform administrator is not a member: RLS hides their user row from
      // the venue's staff. Their name is read now (A-188), never copied.
      const platform = items.some((row) => row.actorType === 'PLATFORM' && row.actorUser === null)
        ? await this.db.auditPlatformActors(tx)
        : new Map<string, string>();
      // A-223, 5: each staff actor's roles in the venue now ("Ivana (vlasnik)"),
      // and the member an entry about a member is about, by their name now.
      const staffIds = [
        ...new Set(items.flatMap((row) => (row.actorUser === null ? [] : [row.actorUser.id]))),
      ];
      const memberIds = [
        ...new Set(
          items.flatMap((row) =>
            row.entityType === 'venue_member' && row.entityId !== null ? [row.entityId] : [],
          ),
        ),
      ];
      const roles = new Map(
        staffIds.length === 0
          ? []
          : (
              await tx.venueMember.findMany({
                where: { venueId, userId: { in: staffIds }, deletedAt: null },
                select: { userId: true, roles: true },
              })
            ).map((member) => [member.userId, member.roles]),
      );
      const targets = new Map(
        memberIds.length === 0
          ? []
          : (
              await tx.venueMember.findMany({
                where: { venueId, id: { in: memberIds } },
                select: { id: true, user: { select: { name: true } } },
              })
            ).map((member) => [member.id, member.user.name]),
      );
      const targetOf = (row: (typeof items)[number]) => {
        const name =
          row.entityType === 'venue_member' && row.entityId !== null
            ? targets.get(row.entityId)
            : undefined;
        return name === undefined ? null : { name };
      };
      const actorOf = (row: (typeof items)[number]) => {
        if (row.actorUser !== null) {
          return {
            id: row.actorUser.id,
            name: row.actorUser.name,
            roles: roles.get(row.actorUser.id) ?? [],
          };
        }
        const name =
          row.actorType === 'PLATFORM' && row.actorUserId !== null
            ? platform.get(row.actorUserId)
            : undefined;
        return name === undefined || row.actorUserId === null
          ? null
          : { id: row.actorUserId, name, roles: [] };
      };
      return {
        items: items.map((row): AuditEntry => ({
          id: row.id,
          createdAt: row.createdAt.toISOString(),
          action: row.action,
          entityType: row.entityType,
          entityId: row.entityId,
          actorType: row.actorType,
          actor: actorOf(row),
          target: targetOf(row),
          before: row.before ?? null,
          after: row.after ?? null,
          requestId: row.requestId,
        })),
        nextCursor: rows.length > query.limit ? (items.at(-1)?.id ?? null) : null,
      };
    });
  }
}

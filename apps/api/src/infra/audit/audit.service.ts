import { Injectable } from '@nestjs/common';
import type { Prisma, TransactionClient } from '@tableflow/database';
import { uuidv7 } from '@tableflow/shared';
import type { ActorType } from '@tableflow/types';
import type { RequestMeta } from '../../common/http/request-context.ts';

export interface AuditEntry {
  /** NULL for events that belong to no venue (authentication, platform administration). */
  readonly venueId?: string | null;
  readonly actorType: ActorType;
  readonly actorUserId?: string | null;
  /** For actions of an anonymous guest (actorType GUEST). */
  readonly actorGuestSessionId?: string | null;
  /** `<entity>.<event>`, lowercase, e.g. `auth.login_failed`, `member.role_changed`. */
  readonly action: string;
  readonly entityType: string;
  readonly entityId?: string | null;
  /** State before/after. NEVER secrets, tokens, password hashes, or free-form personal data. */
  readonly before?: Prisma.InputJsonValue;
  readonly after?: Prisma.InputJsonValue;
  readonly meta?: RequestMeta;
}

/**
 * Writes the append-only audit trail.
 *
 * Always called with the caller's transaction, so the audit row commits or
 * rolls back together with the change it describes. Uses createMany (no
 * RETURNING): a row with venue_id NULL is insertable but, by design, not
 * readable by the runtime role.
 */
@Injectable()
export class AuditService {
  async record(tx: TransactionClient, entry: AuditEntry): Promise<void> {
    await tx.auditLog.createMany({
      data: [
        {
          id: uuidv7(),
          venueId: entry.venueId ?? null,
          actorType: entry.actorType,
          actorUserId: entry.actorUserId ?? null,
          actorGuestSessionId: entry.actorGuestSessionId ?? null,
          action: entry.action,
          entityType: entry.entityType,
          entityId: entry.entityId ?? null,
          ...(entry.before === undefined ? {} : { before: entry.before }),
          ...(entry.after === undefined ? {} : { after: entry.after }),
          ipHash: entry.meta?.ipHash ?? null,
          userAgent: entry.meta?.userAgent ?? null,
          requestId: entry.meta?.requestId ?? null,
        },
      ],
    });
  }
}

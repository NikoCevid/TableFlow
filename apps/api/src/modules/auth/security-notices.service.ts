import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { TransactionClient } from '@tableflow/database';
import { uuidv7 } from '@tableflow/shared';
import type { RequestMeta } from '../../common/http/request-context.ts';
import { LOGGER } from '../../common/tokens.ts';
import { BackgroundTasks } from '../../infra/background-tasks.service.ts';
import { Db } from '../../infra/db/db.service.ts';
import { Mailer } from '../../infra/email/mailer.service.ts';
import type { AppLogger } from '../../infra/logging/logger.ts';
import { deviceOf } from './device.ts';

export type SecurityNoticeKind =
  | 'NEW_DEVICE'
  | 'PASSWORD_CHANGED'
  | 'MFA_ENABLED'
  | 'MFA_DISABLED'
  /** A-205 phase 2e: to every OWNER and MANAGER of the venue (notify_venue_managers). */
  | 'DEVICE_PAIRED'
  | 'DEVICE_REVOKED';

/** A device seen with the same IP (its HMAC) within this many days is known. */
export const KNOWN_DEVICE_DAYS = 30;
/** How often leftovers (a crash, a failed delivery) are swept. */
export const SECURITY_NOTICE_SWEEP_MS = 60_000;
/**
 * The claim's lease (auth_claim_security_notifications). A row is claimed
 * ONE at a time, right before it is sent: the lease only has to outlast one
 * send (SMTP: at most 3 attempts of ~40 s each plus 6 s of pauses, about
 * 2 minutes), never a whole batch. A batch of 50 sent one after another could
 * outlast it, and another instance would then claim and send the same rows.
 */
export const SECURITY_NOTICE_LEASE_MS = 5 * 60_000;
/** Upper bound of claims per run, so one run cannot go on forever. */
const MAX_PER_RUN = 500;

/**
 * Security notifications by e-mail for OWNER and MANAGER (A-204, the
 * compensating control of A-192: they need no second factor).
 *
 * - Written in the transaction of their event (a transactional outbox in
 *   `security_notifications`), so a notification exists exactly when the
 *   event happened. Only for a person who is an active OWNER or MANAGER of
 *   some venue.
 * - Sent after the commit, in the background; a sweep every minute takes
 *   what is left (claim with a 5-minute lease, at least once, given up after
 *   5 attempts or a day).
 * - A notification holds the kind, the general kind of device and the time:
 *   never an IP address, a token or the user agent.
 *
 * A new device: no session of the same person within KNOWN_DEVICE_DAYS with
 * the same kind of device and browser AND the same IP HMAC. The raw IP is
 * never stored (only the HMAC, as for every session).
 */
@Injectable()
export class SecurityNotices implements OnModuleInit, OnModuleDestroy {
  private sweep: ReturnType<typeof setInterval> | undefined;

  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(Mailer) private readonly mailer: Mailer,
    @Inject(BackgroundTasks) private readonly background: BackgroundTasks,
    @Inject(LOGGER) private readonly logger: AppLogger,
  ) {}

  onModuleInit(): void {
    this.sweep = setInterval(() => {
      this.deliverSoon();
    }, SECURITY_NOTICE_SWEEP_MS);
    this.sweep.unref();
  }

  onModuleDestroy(): void {
    if (this.sweep !== undefined) clearInterval(this.sweep);
  }

  /**
   * Writes a notification in the caller's transaction (context: the user),
   * for an active OWNER or MANAGER only. Answers whether one was written.
   */
  async enqueue(
    tx: TransactionClient,
    userId: string,
    kind: SecurityNoticeKind,
    meta: Pick<RequestMeta, 'userAgent'>,
    occurredAt: Date,
  ): Promise<boolean> {
    const written = await tx.$executeRaw`
      INSERT INTO security_notifications (id, user_id, kind, device, occurred_at)
      SELECT ${uuidv7()}::uuid, ${userId}::uuid, ${kind}, ${deviceOf(meta.userAgent)}, ${occurredAt}
       WHERE EXISTS (
         SELECT 1 FROM venue_members AS m
          WHERE m.user_id = ${userId}::uuid AND m.status = 'ACTIVE' AND m.deleted_at IS NULL
            AND m.role IN ('OWNER', 'MANAGER'))`;
    return written === 1;
  }

  /**
   * Whether this sign-in comes from a device the person has not used within
   * KNOWN_DEVICE_DAYS (same kind of device and browser, same IP HMAC).
   * `sessionId` is the session just created, which does not count.
   */
  async isNewDevice(
    tx: TransactionClient,
    userId: string,
    sessionId: string,
    meta: Pick<RequestMeta, 'userAgent' | 'ipHash'>,
    now: Date,
  ): Promise<boolean> {
    const since = new Date(now.getTime() - KNOWN_DEVICE_DAYS * 86_400_000);
    const earlier = await tx.userSession.findMany({
      where: {
        userId,
        id: { not: sessionId },
        createdAt: { gte: since },
        ipHash: meta.ipHash,
      },
      select: { userAgent: true },
      take: 200,
      orderBy: { createdAt: 'desc' },
    });
    const device = deviceOf(meta.userAgent);
    return !earlier.some((session) => deviceOf(session.userAgent) === device);
  }

  /** Sends what is pending, in the background (after the caller's commit). */
  deliverSoon(): void {
    this.background.run('security_notifications', async () => {
      await this.deliver();
    });
  }

  /**
   * Sends every pending notification it can claim, one claim per send. Safe
   * with any number of API instances: the claim takes a row with FOR UPDATE
   * SKIP LOCKED and leases it, so two instances never hold the same row; it
   * reads only committed rows, so an event that rolled back sends nothing.
   * Answers how many were sent.
   */
  async deliver(): Promise<number> {
    let sent = 0;
    for (let round = 0; round < MAX_PER_RUN; round += 1) {
      const claimedAt = Date.now();
      const claimed = await this.db.run(
        {},
        (tx) =>
          tx.$queryRaw<
            {
              id: string;
              email: string;
              kind: SecurityNoticeKind;
              device: string;
              occurred_at: Date;
            }[]
          >`SELECT id, email, kind, device, occurred_at FROM auth_claim_security_notifications(1)`,
      );
      for (const notice of claimed) {
        try {
          await this.mailer.sendSecurityNotice(
            notice.email,
            notice.kind,
            notice.device,
            notice.occurred_at,
          );
          if (Date.now() - claimedAt >= SECURITY_NOTICE_LEASE_MS) {
            // Should not happen (one send is far shorter); if it does, another
            // instance may have sent it as well.
            this.logger.warn(
              { notification: notice.id, kind: notice.kind },
              'security notification sent after its lease ended; it may have been sent twice',
            );
          }
          await this.db.run(
            {},
            (tx) => tx.$queryRaw`SELECT auth_mark_security_notification_sent(${notice.id}::uuid)`,
          );
          sent += 1;
        } catch (error) {
          // No address in the log: the id is enough to find it. Taken again
          // after the lease.
          this.logger.warn(
            { err: error, notification: notice.id, kind: notice.kind },
            'security notification not delivered; it is retried',
          );
        }
      }
      // Nothing claimable (or the claimed row's user is no longer active):
      // done; the sweep comes back within a minute.
      if (claimed.length === 0) return sent;
    }
    return sent;
  }
}

import { Inject, Injectable } from '@nestjs/common';
import { DOMAIN_EVENT_TYPES, type DomainEventType, type RealtimeEvent } from '@tableflow/types';
import type { ListEventsQuery } from '@tableflow/validation';
import { Db } from '../../infra/db/db.service.ts';

export interface EventPage {
  readonly events: readonly RealtimeEvent[];
  /** The venue's latest seq at the time of reading. Remember it; ask `after` it next time. */
  readonly lastSeq: number;
  /** More events follow: ask again `after` the last one returned. */
  readonly hasMore: boolean;
  /**
   * The events after `after` are no longer all available (they were purged,
   * or `after` is not a position of this venue). The client must reload what
   * it shows from the REST endpoints and continue from `lastSeq`.
   */
  readonly reset: boolean;
}

function isDomainEventType(value: string): value is DomainEventType {
  return (DOMAIN_EVENT_TYPES as readonly string[]).includes(value);
}

/**
 * Catch-up for realtime clients: the venue's events after a given seq, from
 * the outbox (published or not: a committed event is a fact, whether or not
 * the worker has pushed it yet). seq is gap-free and in commit order per venue,
 * so "after N" misses nothing that is committed.
 *
 * Only `{type, id, version, seq}` is returned, as over the socket.
 */
@Injectable()
export class EventsService {
  constructor(@Inject(Db) private readonly db: Db) {}

  /** `reader`: a member (venue and user) or a kitchen device (its venue only). */
  list(
    principal: { readonly venueId: string; readonly userId?: string },
    query: ListEventsQuery,
  ): Promise<EventPage> {
    return this.db.snapshot(
      { venueId: principal.venueId, userId: principal.userId ?? null },
      async (tx) => {
        const counter = await tx.venueEventCounter.findUnique({
          where: { venueId: principal.venueId },
          select: { lastSeq: true },
        });
        const lastSeq = Number(counter?.lastSeq ?? 0n);
        const after = query.after;
        if (after === undefined) return { events: [], lastSeq, hasMore: false, reset: false };
        if (after > lastSeq) return { events: [], lastSeq, hasMore: false, reset: true };
        if (after === lastSeq) return { events: [], lastSeq, hasMore: false, reset: false };

        const rows = await tx.outboxEvent.findMany({
          where: { venueId: principal.venueId, seq: { gt: BigInt(after) } },
          orderBy: { seq: 'asc' },
          take: query.limit + 1,
          select: { seq: true, type: true, aggregateId: true, payload: true },
        });
        const page = rows.slice(0, query.limit);
        // The page must be exactly after+1, after+2, ...: a missing seq was
        // purged, and the client must reload instead of missing it.
        if (page.some((row, index) => Number(row.seq) !== after + 1 + index)) {
          return { events: [], lastSeq, hasMore: false, reset: true };
        }
        const events: RealtimeEvent[] = [];
        for (const row of page) {
          const version = (row.payload as { version?: unknown } | null)?.version;
          if (!isDomainEventType(row.type) || typeof version !== 'number') continue;
          events.push({ type: row.type, id: row.aggregateId, version, seq: Number(row.seq) });
        }
        return { events, lastSeq, hasMore: rows.length > query.limit, reset: false };
      },
    );
  }
}

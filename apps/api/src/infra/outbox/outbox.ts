import type { Prisma, TransactionClient } from '@tableflow/database';
import { uuidv7 } from '@tableflow/shared';
import type { DomainEventType, OutboxAggregate } from '@tableflow/types';

export interface OutboxEntry {
  readonly venueId: string;
  readonly type: DomainEventType;
  readonly aggregateType: OutboxAggregate;
  readonly aggregateId: string;
  /**
   * What the relay needs to deliver the event (which rooms, which version).
   * Never business data: clients receive only `{ type, id, version, seq }`
   * and fetch the rest over REST.
   */
  readonly payload: Prisma.InputJsonObject;
  readonly createdAt: Date;
}

/**
 * Writes a domain event to the transactional outbox, in the caller's
 * transaction: the event exists exactly when the change it describes was
 * committed. A relay (the worker, phase 6) publishes it afterwards.
 *
 * The sequence number comes from `next_venue_event_seq()`: gap-free and
 * monotonic per venue (a rolled-back transaction consumes none), so a client
 * that reconnects can ask for everything after the last number it saw.
 */
export async function appendOutboxEvent(
  tx: TransactionClient,
  entry: OutboxEntry,
): Promise<bigint> {
  const rows = await tx.$queryRaw<{ seq: bigint }[]>`
    SELECT next_venue_event_seq(${entry.venueId}::uuid) AS seq`;
  const seq = rows[0]?.seq;
  if (seq === undefined) throw new Error('next_venue_event_seq returned no row');
  await tx.outboxEvent.createMany({
    data: [
      {
        id: uuidv7(),
        venueId: entry.venueId,
        seq,
        type: entry.type,
        aggregateType: entry.aggregateType,
        aggregateId: entry.aggregateId,
        payload: entry.payload,
        createdAt: entry.createdAt,
      },
    ],
  });
  return seq;
}

import pg from 'pg';

/** An outbox row as worker_outbox_claim() returns it. */
export interface ClaimedEvent {
  readonly id: string;
  readonly venueId: string;
  readonly seq: number;
  readonly type: string;
  readonly aggregateId: string;
  readonly payload: unknown;
}

export interface Escalation {
  readonly orderId: string;
  readonly venueId: string;
  readonly seq: number;
}

export interface OperationalStats {
  readonly unacknowledgedOverdue: number;
  readonly unacknowledgedOldestAgeSeconds: number;
  readonly analyticsDaysPending: number;
  readonly venuesOrderingPaused: number;
}

/** What one call of worker_analytics_rollup_day() did. */
export type AnalyticsOutcome = 'computed' | 'none' | 'busy' | 'failed';

export interface Backlog {
  readonly unpublished: number;
  readonly oldestAgeSeconds: number;
}

/**
 * Every time involved (cut-offs, "published at", escalation thresholds) is the
 * DATABASE's clock: the worker passes none.
 *
 * The worker's whole database surface: the worker_* SECURITY DEFINER functions
 * of the realtime_worker migration, called as the worker role
 * (tableflow_worker), which can read or write no table directly.
 *
 * There is no tenant context here on purpose: these functions are the reviewed
 * cross-venue operations (docs/DECISIONS.md, Q-03).
 */
export class WorkerDb {
  readonly pool: pg.Pool;

  constructor(connectionString: string, maxConnections = 5) {
    this.pool = new pg.Pool({ connectionString, max: maxConnections });
    // An idle client that errors (database restart) must not crash the process.
    this.pool.on('error', () => undefined);
  }

  /**
   * Claims a batch of pending events and runs `publish` while they are locked.
   * Marked published only when `publish` resolves; if it throws, the
   * transaction rolls back and the events stay pending (at-least-once).
   */
  async withClaimedBatch(
    limit: number,
    perVenue: number,
    publish: (events: readonly ClaimedEvent[]) => Promise<void>,
  ): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query<{
        id: string;
        venue_id: string;
        seq: string;
        type: string;
        aggregate_id: string;
        payload: unknown;
      }>('SELECT id, venue_id, seq, type, aggregate_id, payload FROM worker_outbox_claim($1, $2)', [
        limit,
        perVenue,
      ]);
      const events = result.rows.map((row) => ({
        id: row.id,
        venueId: row.venue_id,
        seq: Number(row.seq),
        type: row.type,
        aggregateId: row.aggregate_id,
        payload: row.payload,
      }));
      if (events.length > 0) {
        await publish(events);
        await client.query('SELECT worker_outbox_mark_published($1::uuid[])', [
          events.map((event) => event.id),
        ]);
      }
      await client.query('COMMIT');
      return events.length;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async escalate(limit: number): Promise<Escalation[]> {
    const result = await this.pool.query<{ order_id: string; venue_id: string; seq: string }>(
      'SELECT order_id, venue_id, seq FROM worker_escalate_unacknowledged_orders($1)',
      [limit],
    );
    return result.rows.map((row) => ({
      orderId: row.order_id,
      venueId: row.venue_id,
      seq: Number(row.seq),
    }));
  }

  async cleanupGuestSessions(
    retentionDays: number,
    batch: number,
  ): Promise<{ deleted: number; anonymised: number }> {
    const result = await this.pool.query<{ deleted: string; anonymised: string }>(
      'SELECT deleted, anonymised FROM worker_cleanup_guest_sessions($1, $2)',
      [retentionDays, batch],
    );
    const row = result.rows[0];
    return { deleted: Number(row?.deleted ?? 0), anonymised: Number(row?.anonymised ?? 0) };
  }

  async cleanupIdempotencyKeys(batch: number): Promise<number> {
    const result = await this.pool.query<{ n: string }>(
      'SELECT worker_cleanup_idempotency_keys($1) AS n',
      [batch],
    );
    return Number(result.rows[0]?.n ?? 0);
  }

  async cleanupOutbox(keepHours: number, batch: number): Promise<number> {
    const result = await this.pool.query<{ n: string }>(
      'SELECT worker_cleanup_outbox($1, $2) AS n',
      [keepHours, batch],
    );
    return Number(result.rows[0]?.n ?? 0);
  }

  /** One batch of the security notifications' retention (30 days after the event, A-204). */
  async cleanupSecurityNotifications(batch: number): Promise<number> {
    const result = await this.pool.query<{ n: string }>(
      'SELECT cleanup_security_notifications($1) AS n',
      [batch],
    );
    return Number(result.rows[0]?.n ?? 0);
  }

  /** One batch of the note retention (worker_redact_order_notes()): what it did per venue. */
  async redactOrderNotes(
    retentionDays: number,
    batch: number,
  ): Promise<{ venueId: string; orders: number; notes: number }[]> {
    const result = await this.pool.query<{ venue_id: string; orders: string; notes: string }>(
      'SELECT venue_id, orders, notes FROM worker_redact_order_notes($1, $2)',
      [retentionDays, batch],
    );
    return result.rows.map((row) => ({
      venueId: row.venue_id,
      orders: Number(row.orders),
      notes: Number(row.notes),
    }));
  }

  async cleanupAuth(): Promise<{ sessions: number; resetTokens: number }> {
    const result = await this.pool.query<{
      sessions_deleted: string;
      reset_tokens_deleted: string;
    }>('SELECT sessions_deleted, reset_tokens_deleted FROM cleanup_expired_auth()');
    const row = result.rows[0];
    return {
      sessions: Number(row?.sessions_deleted ?? 0),
      resetTokens: Number(row?.reset_tokens_deleted ?? 0),
    };
  }

  async backlog(): Promise<Backlog> {
    const result = await this.pool.query<{ unpublished: string; oldest_age_seconds: number }>(
      'SELECT unpublished, oldest_age_seconds FROM worker_outbox_backlog()',
    );
    const row = result.rows[0];
    return {
      unpublished: Number(row?.unpublished ?? 0),
      oldestAgeSeconds: row?.oldest_age_seconds ?? 0,
    };
  }

  /** Aggregates ONE changed business day (its own transaction); answers what happened. */
  async analyticsRollupDay(): Promise<AnalyticsOutcome> {
    const result = await this.pool.query<{ outcome: string }>(
      'SELECT worker_analytics_rollup_day() AS outcome',
    );
    const outcome = result.rows[0]?.outcome;
    if (
      outcome === 'computed' ||
      outcome === 'none' ||
      outcome === 'busy' ||
      outcome === 'failed'
    ) {
      return outcome;
    }
    throw new Error('worker_analytics_rollup_day: unexpected answer');
  }

  /** Counts for the metrics endpoint (worker_operational_stats()). */
  async operationalStats(): Promise<OperationalStats> {
    const result = await this.pool.query<{
      unacknowledged_overdue: string;
      unacknowledged_oldest_age_seconds: number;
      analytics_days_pending: string;
      venues_ordering_paused: string;
    }>('SELECT * FROM worker_operational_stats()');
    const row = result.rows[0];
    return {
      unacknowledgedOverdue: Number(row?.unacknowledged_overdue ?? 0),
      unacknowledgedOldestAgeSeconds: row?.unacknowledged_oldest_age_seconds ?? 0,
      analyticsDaysPending: Number(row?.analytics_days_pending ?? 0),
      venuesOrderingPaused: Number(row?.venues_ordering_paused ?? 0),
    };
  }

  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

import { routeOutboxEvent } from '@tableflow/shared';
import type { ErrorReporter } from '@tableflow/shared/error-reporting';
import type { ClaimedEvent, WorkerDb } from './db.ts';
import type { WorkerLogger } from './logger.ts';
import type { WorkerMetrics } from './metrics.ts';
import type { RealtimePublisher } from './publisher.ts';

export interface RelayOptions {
  readonly batch: number;
  readonly perVenue: number;
  /** Pause when there was nothing to publish. */
  readonly idleMs: number;
  /** Longest pause after repeated failures (exponential backoff up to this). */
  readonly maxBackoffMs?: number;
  /** Counters of published events and failed batches. */
  readonly metrics?: Pick<WorkerMetrics, 'published' | 'relayFailures'>;
  /** Unexpected failures: the first of a streak, and undeliverable events. */
  readonly errors?: ErrorReporter;
}

/**
 * The outbox relay: publishes committed outbox events to the realtime clients.
 *
 * - Only one relay publishes at a time (the database claim takes an advisory
 *   lock); more worker instances simply stand by.
 * - Per venue, events go out in seq order; a batch holds at most `perVenue`
 *   events of one venue.
 * - At-least-once: events are marked published only after Redis accepted every
 *   message. If Redis (or the database) is down, nothing is marked, and the
 *   same events go out once it is back. Clients ignore what they already have
 *   (`version`) and catch up by `seq`.
 * - An event no client can understand (unknown type, malformed payload) is
 *   logged and marked published: retrying cannot fix it.
 */
export class OutboxRelay {
  private running = false;
  private loop: Promise<void> | undefined;
  private wake: (() => void) | undefined;
  private failures = 0;

  constructor(
    private readonly db: WorkerDb,
    private readonly publisher: RealtimePublisher,
    private readonly logger: WorkerLogger,
    private readonly options: RelayOptions,
  ) {}

  /** Publishes one batch. Returns how many events it published. */
  async runOnce(): Promise<number> {
    return this.db.withClaimedBatch(this.options.batch, this.options.perVenue, async (events) => {
      await this.publisher.publish(events.flatMap((event) => this.route(event)));
    });
  }

  private route(event: ClaimedEvent) {
    const deliveries = routeOutboxEvent(event);
    if (deliveries.length === 0) {
      this.logger.error(
        { outbox_event_id: event.id, type: event.type, venueId: event.venueId },
        'outbox event cannot be delivered (unknown type or malformed payload); marking it published',
      );
      this.options.errors?.report(new Error('outbox event cannot be delivered'), {
        kind: 'outbox_undeliverable',
      });
    }
    return deliveries;
  }

  private isRunning(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = this.run();
  }

  /** Stops after the batch in progress. */
  async stop(): Promise<void> {
    this.running = false;
    this.wake?.();
    await this.loop;
  }

  private async run(): Promise<void> {
    while (this.running) {
      let pauseMs: number;
      try {
        const published = await this.runOnce();
        if (published > 0) this.options.metrics?.published.inc(published);
        if (this.failures > 0)
          this.logger.info({ after_failures: this.failures }, 'outbox relay recovered');
        this.failures = 0;
        if (published > 0) this.logger.debug({ published }, 'outbox events published');
        // A full batch means more is waiting: go on at once.
        pauseMs = published >= this.options.batch ? 0 : this.options.idleMs;
      } catch (error) {
        this.failures += 1;
        this.options.metrics?.relayFailures.inc();
        const maxBackoff = this.options.maxBackoffMs ?? 5000;
        pauseMs = Math.min(maxBackoff, this.options.idleMs * 2 ** Math.min(this.failures, 10));
        this.logger.error(
          { err: error, consecutive_failures: this.failures, retry_in_ms: pauseMs },
          'outbox relay failed; events stay pending and will be retried',
        );
        // One report per outage, not one per retry.
        if (this.failures === 1)
          this.options.errors?.report(error, { kind: 'outbox_relay_failed' });
      }
      // stop() may have been called while the batch ran.
      if (pauseMs > 0 && this.isRunning()) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, pauseMs);
          this.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        this.wake = undefined;
      }
    }
  }
}

import { Inject, Injectable } from '@nestjs/common';
import { LOGGER, METRICS } from '../common/tokens.ts';
import type { ApiMetrics } from './metrics/metrics.ts';
import type { AppLogger } from './logging/logger.ts';

/**
 * Work that must not delay or influence the HTTP response: sending mail and,
 * for endpoints that must not reveal whether an account exists, the whole
 * handler body (so response time carries no signal).
 *
 * This is an in-process stopgap until the worker and the transactional outbox
 * exist (phase 6). A task is lost if the process dies before it runs, which is
 * acceptable for a password reset mail (the user asks again) and nothing else.
 */
@Injectable()
export class BackgroundTasks {
  private readonly pending = new Set<Promise<void>>();

  constructor(
    @Inject(LOGGER) private readonly logger: AppLogger,
    @Inject(METRICS) private readonly metrics: ApiMetrics,
  ) {}

  run(name: string, task: () => Promise<void>): void {
    const promise = (async () => {
      try {
        await task();
      } catch (error) {
        this.logger.error({ task: name, err: error }, 'background task failed');
        this.metrics.backgroundFailures.inc({ task: name });
      }
    })();
    this.pending.add(promise);
    void promise.finally(() => this.pending.delete(promise));
  }

  /** Waits for everything queued so far, including tasks queued by tasks. Used by tests and shutdown. */
  async drain(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.all([...this.pending]);
    }
  }
}

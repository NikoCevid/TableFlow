import { Emitter } from '@socket.io/redis-emitter';
import type { RealtimeDelivery } from '@tableflow/shared';
import { REALTIME } from '@tableflow/types';
import type { Redis } from 'ioredis';

/**
 * The Socket.IO Redis emitter publishes fire-and-forget. The relay must know
 * whether Redis accepted every message before it marks events published, so
 * the emitter is given this client: it forwards PUBLISH to Redis and keeps the
 * promises, which `flush()` then awaits. With `enableOfflineQueue: false` on
 * the Redis client, an unreachable Redis rejects at once instead of queueing.
 *
 * A successful PUBLISH is all Redis pub/sub promises: an API instance that is
 * disconnected at that moment misses the message. Clients cover that with the
 * catch-up endpoint and polling (at-least-once overall, never lost data).
 */
class TrackingClient {
  private pending: Promise<unknown>[] = [];

  constructor(private readonly redis: Redis) {}

  publish(channel: string, message: string | Buffer): Promise<number> {
    const result = this.redis.publish(channel, message);
    // Observed here so a rejection is never "unhandled"; flush() reports it.
    result.catch(() => undefined);
    this.pending.push(result);
    return result;
  }

  async flush(): Promise<void> {
    const pending = this.pending;
    this.pending = [];
    await Promise.all(pending);
  }
}

export class RealtimePublisher {
  private readonly client: TrackingClient;
  private readonly emitter: Emitter;

  constructor(redis: Redis) {
    this.client = new TrackingClient(redis);
    this.emitter = new Emitter(this.client);
  }

  /** Publishes deliveries and resolves once Redis has accepted all of them. */
  async publish(deliveries: readonly RealtimeDelivery[]): Promise<void> {
    for (const delivery of deliveries) {
      this.emitter
        .of(delivery.namespace)
        .to(delivery.room)
        .emit(REALTIME.eventName, delivery.event);
    }
    await this.client.flush();
  }
}

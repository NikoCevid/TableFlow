import type { Server as HttpServer } from 'node:http';
import { type BeforeApplicationShutdown, Inject, Injectable } from '@nestjs/common';
import { createAdapter } from '@socket.io/redis-adapter';
import type { Env } from '@tableflow/config';
import { realtimeRooms } from '@tableflow/shared';
import { type GuestRealtimeEvent, REALTIME, type RealtimeEvent } from '@tableflow/types';
import { Redis } from 'ioredis';
import { type Namespace, Server, type Socket } from 'socket.io';
import { clientAddressKey } from '../../common/security/client-address.ts';
import { hashIp, sha256Hex } from '../../common/security/tokens.ts';
import { ENV, LOGGER, METRICS, RATE_LIMITER, RATE_LIMITS, REDIS } from '../../common/tokens.ts';
import type { ApiMetrics } from '../../infra/metrics/metrics.ts';
import { Db } from '../../infra/db/db.service.ts';
import type { AppLogger } from '../../infra/logging/logger.ts';
import type { RateLimiter, RateLimits } from '../../infra/rate-limit/rate-limiter.ts';
import { SessionService } from '../auth/session.service.ts';
import { DeviceSessionService } from '../devices/device-session.service.ts';
import { GuestSessionService } from '../guest/guest-session.service.ts';
import { clientIp } from './client-ip.ts';
import {
  type DeviceConnection,
  type GuestConnection,
  type RealtimeRefusal,
  type StaffConnection,
  authenticateDevice,
  authenticateGuest,
  authenticateStaff,
  checkDevice,
  checkGuest,
  checkStaff,
  hasStaffCookie,
  isOriginAllowed,
} from './realtime-handshake.ts';

type Connection = StaffConnection | GuestConnection | DeviceConnection;

interface SocketData {
  connection?: Connection;
}

/** What the server sends. Clients send nothing. */
interface ServerToClientEvents {
  event: (event: RealtimeEvent | GuestRealtimeEvent) => void;
  ended: (payload: { code: RealtimeRefusal }) => void;
}
type NoEvents = Record<string, never>;
type AppServer = Server<NoEvents, ServerToClientEvents, NoEvents, SocketData>;
type AppSocket = Socket<NoEvents, ServerToClientEvents, NoEvents, SocketData>;

/** A refused handshake: Socket.IO sends `data` to the client as `connect_error`. */
class RefusedError extends Error {
  readonly data: { readonly code: RealtimeRefusal };
  constructor(code: RealtimeRefusal) {
    super(code);
    this.data = { code };
  }
}

/** Largest message a client may send. Clients send nothing; this caps abuse. */
const MAX_CLIENT_MESSAGE_BYTES = 1024;

/**
 * Realtime delivery (Socket.IO).
 *
 * - Two namespaces: `/staff` (a member's view of one venue) and `/guest` (one
 *   guest session). Authentication is the HTTP session cookie, checked in the
 *   handshake. The server puts each socket into its rooms; clients cannot join
 *   or leave rooms, and anything they send is ignored.
 * - Events are published by the WORKER from the transactional outbox (through
 *   the Redis adapter, so every API instance delivers them). They carry only
 *   `{type, id, version, seq}`: clients refetch over REST, which authorises
 *   every read again.
 * - Every open socket is re-checked every REALTIME_REVALIDATE_SECONDS against
 *   live data, and revocations made through the API end the affected sockets
 *   at once (best effort; the re-check is the guarantee).
 *
 * Without Redis (tests, `redis: null`) the in-memory adapter is used, which
 * only reaches sockets of this process.
 */
@Injectable()
export class RealtimeService implements BeforeApplicationShutdown {
  private io: AppServer | undefined;
  private adapterClients: Redis[] = [];
  private revalidation: NodeJS.Timeout | undefined;
  /** The re-check pass running now, if any. */
  private pass: Promise<void> | undefined;
  /** The one pass queued behind it for calls that arrived meanwhile. */
  private nextPass: Promise<void> | undefined;

  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(METRICS) private readonly metrics: ApiMetrics,
    @Inject(LOGGER) private readonly logger: AppLogger,
    @Inject(REDIS) private readonly redis: Redis | undefined,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
    @Inject(RATE_LIMITS) private readonly limits: RateLimits,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(GuestSessionService) private readonly guests: GuestSessionService,
    @Inject(Db) private readonly db: Db,
    @Inject(DeviceSessionService) private readonly devices: DeviceSessionService,
  ) {}

  /** The Socket.IO server, once attached (tests use it to emit and inspect). */
  get server(): AppServer | undefined {
    return this.io;
  }

  attach(httpServer: HttpServer): void {
    if (this.io !== undefined) throw new Error('realtime server already attached');
    const io: AppServer = new Server(httpServer, {
      path: REALTIME.path,
      serveClient: false,
      maxHttpBufferSize: MAX_CLIENT_MESSAGE_BYTES,
      // Long polling stays available for networks that break WebSockets.
      transports: ['websocket', 'polling'],
      cors: { origin: this.env.webOrigin, credentials: true },
      // Refused before any Socket.IO work: a foreign page cannot open a socket
      // with the user's cookies (cross-site WebSocket hijacking).
      allowRequest: (req, callback) => {
        const allowed = isOriginAllowed(req, this.env);
        callback(allowed ? null : 'ORIGIN_REJECTED', allowed);
      },
    });

    if (this.redis !== undefined) {
      const pub = new Redis(this.env.redisUrl, { lazyConnect: false });
      const sub = pub.duplicate();
      for (const client of [pub, sub]) {
        client.on('error', (error: Error) => {
          this.logger.warn({ err: error }, 'realtime redis adapter connection error');
        });
      }
      // The adapter sends these and ignores the answer. A command still queued
      // when the client disconnects is rejected with nobody listening.
      for (const [client, method] of [
        [sub, 'subscribe'],
        [sub, 'psubscribe'],
        [pub, 'publish'],
      ] as const) {
        const original = client[method].bind(client) as (...args: unknown[]) => Promise<unknown>;
        Object.assign(client, {
          [method]: (...args: unknown[]) => {
            const answer = original(...args);
            answer.catch((error: unknown) => {
              this.logger.warn({ err: error }, 'realtime redis adapter command failed');
            });
            return answer;
          },
        });
      }
      this.adapterClients = [pub, sub];
      io.adapter(createAdapter(pub, sub));
    }

    const staff = io.of(REALTIME.staffNamespace);
    staff.use((socket, next) => {
      this.admitStaff(socket).then(
        () => {
          next();
        },
        (error: unknown) => {
          next(this.refusal(error));
        },
      );
    });
    staff.on('connection', (socket) => {
      this.onConnected(socket);
    });

    const guest = io.of(REALTIME.guestNamespace);
    guest.use((socket, next) => {
      this.admitGuest(socket).then(
        () => {
          next();
        },
        (error: unknown) => {
          next(this.refusal(error));
        },
      );
    });
    guest.on('connection', (socket) => {
      this.onConnected(socket);
    });
    this.metrics.countRealtimeWith(() => ({
      staff: staff.sockets.size,
      guest: guest.sockets.size,
    }));

    // The main namespace is not used: nothing may connect there.
    io.of('/').use((_socket, next) => {
      next(new RefusedError('NOT_FOUND'));
    });

    this.io = io;
    this.revalidation = setInterval(() => {
      void this.revalidateAll();
    }, this.env.realtimeRevalidateSeconds * 1000);
    this.revalidation.unref();
  }

  // ---- admission -----------------------------------------------------------

  private async admitStaff(socket: AppSocket): Promise<void> {
    await this.checkRate(socket, 'open');
    const auth = socket.handshake.auth as { venueId?: unknown } | undefined;
    // A-205 phase 2e: a kitchen device without a staff session.
    if (!hasStaffCookie(socket.request, this.env)) {
      const device = await authenticateDevice(socket.request, auth?.venueId, {
        devices: this.devices,
        env: this.env,
      });
      if (device.ok) {
        socket.data.connection = device.connection;
        await socket.join([
          realtimeRooms.venueStaff(device.connection.venueId),
          realtimeRooms.device(device.connection.deviceId),
        ]);
        return;
      }
      // A device cookie that is no longer valid says so; no cookie at all is the staff check's answer.
      if (device.code !== 'UNAUTHENTICATED') throw new RefusedError(device.code);
    }
    const result = await authenticateStaff(socket.request, auth?.venueId, {
      sessions: this.sessions,
      db: this.db,
      env: this.env,
    });
    if (!result.ok) throw new RefusedError(result.code);
    const connection = result.connection;
    socket.data.connection = connection;
    await socket.join([
      realtimeRooms.venueStaff(connection.venueId),
      realtimeRooms.staffSession(connection.sessionId),
      realtimeRooms.user(connection.userId),
      realtimeRooms.member(connection.memberId),
    ]);
  }

  private async admitGuest(socket: AppSocket): Promise<void> {
    await this.checkRate(socket, 'closed');
    const result = await authenticateGuest(socket.request, { guests: this.guests, env: this.env });
    if (!result.ok) throw new RefusedError(result.code);
    const connection = result.connection;
    socket.data.connection = connection;
    await socket.join([
      realtimeRooms.guestSession(connection.guestSessionId),
      realtimeRooms.tableGuests(connection.tableId),
      realtimeRooms.venueGuests(connection.venueId),
    ]);
  }

  private async checkRate(socket: AppSocket, onLimiterFailure: 'open' | 'closed'): Promise<void> {
    const ip = clientIp(socket.request, this.env.trustProxyHops);
    const ipHash = hashIp(clientAddressKey(ip), this.env.ipHashSecret);
    const rule = this.limits.realtimeConnectPerIp;
    try {
      const result = await this.limiter.hit(
        `realtimeConnectPerIp:${sha256Hex(ipHash)}`,
        rule.limit,
        rule.windowSeconds,
      );
      if (!result.allowed) throw new RefusedError('RATE_LIMITED');
    } catch (error) {
      if (error instanceof RefusedError) throw error;
      this.logger.error({ err: error, rule: 'realtimeConnectPerIp' }, 'rate limiter unavailable');
      this.metrics.rateLimiterErrors.inc({ mode: onLimiterFailure });
      if (onLimiterFailure === 'closed') throw new RefusedError('RATE_LIMITED');
    }
  }

  private refusal(error: unknown): RefusedError {
    if (error instanceof RefusedError) {
      this.metrics.realtimeRefused.inc({ code: error.data.code });
      return error;
    }
    this.logger.error({ err: error }, 'realtime handshake failed');
    this.metrics.realtimeRefused.inc({ code: 'INTERNAL_ERROR' });
    // Never the internal error itself: the client learns nothing about it.
    return new RefusedError('UNAUTHENTICATED');
  }

  private onConnected(socket: AppSocket): void {
    // Clients have nothing to say. Rooms are the server's decision alone.
    socket.onAny(() => undefined);
    const connection = socket.data.connection;
    this.logger.debug(
      connection?.kind === 'staff'
        ? { realtime: 'staff', userId: connection.userId, venueId: connection.venueId }
        : connection?.kind === 'device'
          ? { realtime: 'device', deviceId: connection.deviceId, venueId: connection.venueId }
          : { realtime: 'guest', venueId: connection?.venueId },
      'realtime connection opened',
    );
  }

  // ---- re-checks -----------------------------------------------------------

  /**
   * Re-checks every socket of THIS process. Public for tests.
   *
   * Resolves only after a pass that STARTED after this call has finished. A
   * call while a pass is running (the timer's, or another caller's) used to
   * return at once, doing nothing: the running pass may already have checked
   * the sockets that a change had just made invalid, so they stayed open
   * until the next interval. Now such a call waits for the running pass and
   * then for one more; calls arriving meanwhile share that one more pass.
   * Passes never overlap.
   */
  revalidateAll(): Promise<void> {
    if (this.io === undefined) return Promise.resolve();
    if (this.pass === undefined) {
      this.pass = this.revalidatePass().finally(() => {
        this.pass = undefined;
      });
      return this.pass;
    }
    this.nextPass ??= this.pass.then(() => {
      this.nextPass = undefined;
      return this.revalidateAll();
    });
    return this.nextPass;
  }

  private async revalidatePass(): Promise<void> {
    const io = this.io;
    if (io === undefined) return;
    for (const namespace of [REALTIME.staffNamespace, REALTIME.guestNamespace]) {
      for (const socket of io.of(namespace).sockets.values()) {
        await this.revalidate(socket);
      }
    }
  }

  private async revalidate(socket: AppSocket): Promise<void> {
    const connection = socket.data.connection;
    if (connection === undefined) {
      socket.disconnect(true);
      return;
    }
    let code: RealtimeRefusal | undefined;
    try {
      const result =
        connection.kind === 'staff'
          ? await checkStaff(
              connection.tokenHash,
              connection.venueId,
              { sessions: this.sessions, db: this.db, env: this.env },
              connection,
            )
          : connection.kind === 'device'
            ? await checkDevice(
                connection.tokenHash,
                connection.venueId,
                { devices: this.devices, env: this.env },
                connection.deviceId,
              )
            : await checkGuest(
                connection.tokenHash,
                { guests: this.guests, env: this.env },
                connection.guestSessionId,
              );
      if (!result.ok) code = result.code;
    } catch (error) {
      // The database is unreachable: keep the socket. It carries no data, and
      // every REST read it triggers is authorised again.
      this.logger.warn({ err: error }, 'realtime re-check failed; will retry');
      return;
    }
    if (code !== undefined) this.end(socket, code);
  }

  private end(socket: AppSocket, code: RealtimeRefusal): void {
    socket.emit('ended', { code });
    socket.disconnect(true);
  }

  // ---- immediate ends (after a committed change; best effort) --------------

  /** Logout or revocation of one staff session. */
  endStaffSession(sessionId: string): void {
    this.endRoom(REALTIME.staffNamespace, realtimeRooms.staffSession(sessionId), 'UNAUTHENTICATED');
  }

  /** Every staff session of a user, optionally except one (password change keeps the current one). */
  endUserSessions(userId: string, exceptSessionId?: string): void {
    const io = this.io;
    if (io === undefined) return;
    let target = io.of(REALTIME.staffNamespace).in(realtimeRooms.user(userId));
    if (exceptSessionId !== undefined)
      target = target.except(realtimeRooms.staffSession(exceptSessionId));
    this.endTarget(target, 'UNAUTHENTICATED');
  }

  /** A membership changed (role, status) or was removed: its sockets start over. */
  endMember(memberId: string): void {
    this.endRoom(REALTIME.staffNamespace, realtimeRooms.member(memberId), 'FORBIDDEN');
  }

  /** A kitchen device was revoked (A-205 phase 2e): its sockets end now. */
  endDevice(deviceId: string): void {
    this.endRoom(REALTIME.staffNamespace, realtimeRooms.device(deviceId), 'UNAUTHENTICATED');
  }

  /** A table's code was rotated or revoked, or the table switched off: its guests reconnect. */
  endTableGuests(tableId: string): void {
    this.endRoom(REALTIME.guestNamespace, realtimeRooms.tableGuests(tableId), 'SESSION_EXPIRED');
  }

  private endRoom(namespace: string, room: string, code: RealtimeRefusal): void {
    const io = this.io;
    if (io === undefined) return;
    this.endTarget(io.of(namespace).in(room), code);
  }

  private endTarget(
    target: ReturnType<Namespace<NoEvents, ServerToClientEvents>['in']>,
    code: RealtimeRefusal,
  ): void {
    try {
      target.emit('ended', { code });
      target.disconnectSockets(true);
    } catch (error) {
      this.logger.warn({ err: error }, 'ending realtime connections failed; the re-check will');
    }
  }

  /**
   * Before Nest closes the HTTP server: an open WebSocket would keep it from
   * closing. The engine is closed here; the HTTP server stays Nest's to close.
   */
  beforeApplicationShutdown(): void {
    if (this.revalidation !== undefined) clearInterval(this.revalidation);
    const io = this.io;
    this.io = undefined;
    if (io !== undefined) {
      io.disconnectSockets(true);
      io.engine.close();
    }
    for (const client of this.adapterClients) client.disconnect();
    this.adapterClients = [];
  }
}

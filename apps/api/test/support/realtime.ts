import { SESSION_COOKIE_NAME } from '@tableflow/shared';
import { REALTIME } from '@tableflow/types';
import { type Socket, io } from 'socket.io-client';
import type supertest from 'supertest';
import { RealtimeService } from '../../src/modules/realtime/realtime.service.ts';
import {
  API,
  PASSWORD,
  type TestApp,
  WEB_ORIGIN,
  browser,
  guestCookieOf,
  scan,
  sessionCookieOf,
} from './harness.ts';

/** A signed-in staff member: the agent for REST, the raw cookie for the socket. */
export interface StaffLogin {
  readonly agent: supertest.Agent;
  readonly cookie: string;
}

export async function staffLogin(t: TestApp, email: string): Promise<StaffLogin> {
  const agent = t.request();
  const response = await agent
    .post(`${API}/auth/login`)
    .set(browser)
    .send({ email, password: PASSWORD });
  const cookie = sessionCookieOf(response);
  if (response.status !== 200 || cookie === undefined) {
    throw new Error(`staffLogin(${email}) failed: ${response.status}`);
  }
  return { agent, cookie: `${SESSION_COOKIE_NAME}=${cookie}` };
}

export interface GuestLogin {
  readonly agent: supertest.Agent;
  readonly cookie: string;
}

/** Scans a table's code; returns the guest agent and the guest cookie. */
export async function guestLogin(t: TestApp, token: string): Promise<GuestLogin> {
  const agent = t.request();
  const response = await scan(t, token, agent);
  const value = guestCookieOf(response);
  if (response.status !== 201 || value === undefined) {
    throw new Error(`guestLogin failed: ${response.status}`);
  }
  return { agent, cookie: `tf_guest=${value}` };
}

export interface ConnectOptions {
  readonly cookie?: string;
  readonly venueId?: unknown;
  /** Default: the web app's origin. `null`: no Origin header at all. */
  readonly origin?: string | null;
  readonly headers?: Record<string, string>;
}

export type ConnectResult =
  | { readonly ok: true; readonly socket: Socket }
  | { readonly ok: false; readonly code: string | undefined; readonly message: string };

const sockets = new Set<Socket>();

/** Opens a socket like a browser on the web app would (WebSocket transport, cookies, Origin). */
export function connect(
  t: TestApp,
  namespace: string,
  options: ConnectOptions = {},
): Promise<ConnectResult> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.cookie !== undefined) headers.cookie = options.cookie;
  const origin = options.origin === undefined ? WEB_ORIGIN : options.origin;
  if (origin !== null) headers.origin = origin;

  const socket = io(`${t.baseUrl}${namespace}`, {
    path: REALTIME.path,
    transports: ['websocket'],
    reconnection: false,
    timeout: 5000,
    extraHeaders: headers,
    auth: options.venueId === undefined ? {} : { venueId: options.venueId },
    forceNew: true,
  });
  sockets.add(socket);
  return new Promise((resolve) => {
    socket.once('connect', () => {
      resolve({ ok: true, socket });
    });
    socket.once('connect_error', (error: Error & { data?: { code?: string } }) => {
      socket.close();
      resolve({ ok: false, code: error.data?.code, message: error.message });
    });
  });
}

/** Connects and fails the test if refused. */
export async function connected(
  t: TestApp,
  namespace: string,
  options: ConnectOptions = {},
): Promise<Socket> {
  const result = await connect(t, namespace, options);
  if (!result.ok) throw new Error(`connect refused: ${String(result.code)} ${result.message}`);
  return result.socket;
}

/** Collects everything a socket receives, for assertions. */
export function recorder(socket: Socket): {
  readonly events: unknown[];
  readonly ended: unknown[];
  readonly disconnects: string[];
} {
  const record = { events: [] as unknown[], ended: [] as unknown[], disconnects: [] as string[] };
  socket.on(REALTIME.eventName, (event: unknown) => {
    record.events.push(event);
  });
  socket.on(REALTIME.endedEventName, (payload: unknown) => {
    record.ended.push(payload);
  });
  socket.on('disconnect', (reason: string) => {
    record.disconnects.push(reason);
  });
  return record;
}

/** Resolves when `predicate` holds, polling briefly; fails after `timeoutMs`. */
export async function eventually(
  predicate: () => boolean,
  timeoutMs = 3000,
  what = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Gives in-flight messages a moment, for "nothing arrives" assertions. */
export function settle(ms = 150): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function realtimeOf(t: TestApp): RealtimeService {
  return t.app.get(RealtimeService);
}

export function closeAllSockets(): void {
  for (const socket of sockets) socket.close();
  sockets.clear();
}

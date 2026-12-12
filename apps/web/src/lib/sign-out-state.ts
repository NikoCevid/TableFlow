/**
 * Whether the person signed out on purpose (A-224 B): then a page that finds
 * its session gone goes to the plain sign-in page, never to "sign in and come
 * back here". `?next=` is only for someone who opens a protected page without
 * being signed in.
 *
 * A session read that was already on its way when "Odjava" was pressed (React
 * reads twice in development; a landing redirect mounts a new page while the
 * sign-out is running) may still answer "signed in". Such an answer must not
 * end the signed-out state; only a read that started after the sign-out
 * finished, and found a session (someone signed in again), does.
 */
export type SignOutPhase = 'none' | 'pending' | 'done';

/** What a session read saw when it started. */
export interface ReadTicket {
  readonly phase: SignOutPhase;
  readonly epoch: number;
}

export interface SignOutTracker {
  /** "Odjava" was pressed; the request is on its way. */
  begin(): void;
  /** The server confirmed (or the session was already gone). */
  finish(): void;
  /** The sign-out failed: still signed in. */
  abort(): void;
  /** Call when a session read starts. */
  readStarted(): ReadTicket;
  /** Call when that read found a session. */
  sessionFound(ticket: ReadTicket): void;
  /** True from "Odjava" until someone is signed in again. */
  signedOut(): boolean;
}

export function createSignOutTracker(): SignOutTracker {
  let phase: SignOutPhase = 'none';
  let epoch = 0;
  return {
    begin() {
      phase = 'pending';
      epoch += 1;
    },
    finish() {
      phase = 'done';
      epoch += 1;
    },
    abort() {
      phase = 'none';
      epoch += 1;
    },
    readStarted() {
      return { phase, epoch };
    },
    sessionFound(ticket) {
      if (phase === 'done' && ticket.phase === 'done' && ticket.epoch === epoch) phase = 'none';
    },
    signedOut() {
      return phase !== 'none';
    },
  };
}

/** Source of time. Injected so tests can move it (session expiry, lockout, TOTP steps). */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = {
  now: () => new Date(),
};

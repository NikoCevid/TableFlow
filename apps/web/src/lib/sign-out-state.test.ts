import { describe, expect, it } from 'vitest';
import { createSignOutTracker } from './sign-out-state.ts';

describe('signing out on purpose (A-224 B)', () => {
  it('is signed out from "Odjava" on, and after the server confirmed', () => {
    const state = createSignOutTracker();
    expect(state.signedOut()).toBe(false);
    state.begin();
    expect(state.signedOut()).toBe(true);
    state.finish();
    expect(state.signedOut()).toBe(true);
  });

  it('a read that started before "Odjava" and answers "signed in" late changes nothing', () => {
    const state = createSignOutTracker();
    const early = state.readStarted();
    state.begin();
    state.sessionFound(early);
    expect(state.signedOut()).toBe(true);
    state.finish();
    state.sessionFound(early);
    expect(state.signedOut()).toBe(true);
  });

  it('a read that started while signing out (the second read of development) changes nothing', () => {
    const state = createSignOutTracker();
    state.begin();
    const during = state.readStarted();
    state.finish();
    state.sessionFound(during);
    expect(state.signedOut()).toBe(true);
  });

  it('a read that started after the sign-out and finds a session means someone signed in again', () => {
    const state = createSignOutTracker();
    state.begin();
    state.finish();
    const after = state.readStarted();
    state.sessionFound(after);
    expect(state.signedOut()).toBe(false);
  });

  it('a failed sign-out leaves the person signed in', () => {
    const state = createSignOutTracker();
    state.begin();
    state.abort();
    expect(state.signedOut()).toBe(false);
  });

  it('a second sign-out after signing in again is tracked like the first', () => {
    const state = createSignOutTracker();
    state.begin();
    state.finish();
    state.sessionFound(state.readStarted());
    const before = state.readStarted();
    state.begin();
    state.finish();
    state.sessionFound(before);
    expect(state.signedOut()).toBe(true);
  });
});

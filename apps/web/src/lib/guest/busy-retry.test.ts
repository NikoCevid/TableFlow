import { ApiError, NetworkError } from '@tableflow/api-client';
import { describe, expect, it } from 'vitest';
import { BUSY_ATTEMPTS, retryWhileBusy } from './busy-retry.ts';

const busy = (retryAfter?: number) =>
  new ApiError(409, 'CONFLICT', { reason: 'busy_try_again' }, undefined, 'busy', retryAfter);

function scene(answers: readonly (Error | string)[]) {
  const waits: number[] = [];
  let sends = 0;
  return {
    waits,
    sends: () => sends,
    run: () =>
      retryWhileBusy(
        () => {
          const answer = answers[sends];
          sends += 1;
          return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer ?? '');
        },
        {
          spreadMs: 0,
          sleep: (ms) => {
            waits.push(ms);
            return Promise.resolve();
          },
        },
      ),
  };
}

describe('retryWhileBusy', () => {
  it('never waits when the first answer is good', async () => {
    const s = scene(['ok']);
    await expect(s.run()).resolves.toBe('ok');
    expect(s.sends()).toBe(1);
    expect(s.waits).toEqual([]);
  });

  it('tries again as the server asks, and the guest sees only the result', async () => {
    const s = scene([busy(1), busy(2), 'ok']);
    await expect(s.run()).resolves.toBe('ok');
    expect(s.sends()).toBe(3);
    expect(s.waits).toEqual([1000, 2000]);
  });

  it('gives up after the last attempt, with the same error for the page to show', async () => {
    const last = busy(1);
    const s = scene([busy(1), busy(1), last, 'never']);
    await expect(s.run()).rejects.toBe(last);
    expect(s.sends()).toBe(BUSY_ATTEMPTS);
    expect(BUSY_ATTEMPTS).toBeLessThanOrEqual(3);
  });

  it('waits a second without a Retry-After, and never long whatever it says', async () => {
    const s = scene([busy(), busy(3600), 'ok']);
    await s.run();
    expect(s.waits).toEqual([1000, 5000]);
  });

  it.each([
    [
      'another conflict',
      new ApiError(409, 'CONFLICT', { reason: 'too_many_open_orders' }, undefined, ''),
    ],
    ['a price change', new ApiError(409, 'PRICE_CHANGED', {}, undefined, '')],
    ['a rate limit', new ApiError(429, 'RATE_LIMITED', {}, undefined, '', 60)],
    ['a server failure', new ApiError(500, 'INTERNAL_ERROR', {}, undefined, '')],
    ['a lost answer', new NetworkError(new Error('offline'))],
  ])('does not retry %s: that is for the page to decide', async (_name, error) => {
    const s = scene([error, 'never']);
    await expect(s.run()).rejects.toBe(error);
    expect(s.sends()).toBe(1);
  });
});

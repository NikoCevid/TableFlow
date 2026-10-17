import { describe, expect, it } from 'vitest';
import { ApiError, NetworkError, call, callWithResponse, toApiError } from './client.ts';

const answer = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  Promise.resolve({
    data: status < 400 ? body : undefined,
    error: status >= 400 ? body : undefined,
    response: new Response(null, { status, headers }),
  });

describe('call', () => {
  it('returns the data of a success, with the response when asked', async () => {
    expect(await call(answer(200, { a: 1 }))).toEqual({ a: 1 });
    const { data, response } = await callWithResponse(
      answer(201, { id: 'x' }, { 'Idempotent-Replayed': 'true' }),
    );
    expect(data).toEqual({ id: 'x' });
    expect(response.headers.get('idempotent-replayed')).toBe('true');
  });

  it('turns an error envelope into an ApiError, and anything unexpected into INTERNAL_ERROR', async () => {
    await expect(
      call(answer(409, { error: { code: 'PRICE_CHANGED', details: { totalGross: 5 } } })),
    ).rejects.toMatchObject({ status: 409, code: 'PRICE_CHANGED', details: { totalGross: 5 } });
    expect(toApiError(500, 'html')).toMatchObject({ code: 'INTERNAL_ERROR', details: {} });
    expect(toApiError(418, { error: { code: 'NOPE' } }).code).toBe('INTERNAL_ERROR');
  });

  it('a failed network is a NetworkError: nothing is known to have happened', async () => {
    const failing = Promise.reject(new TypeError('fetch failed'));
    await expect(call(failing)).rejects.toBeInstanceOf(NetworkError);
    await expect(call(failing)).rejects.not.toBeInstanceOf(ApiError);
  });
});

import { describe, expect, it } from 'vitest';
import { DB_ERROR_CODES, sqlStateOf } from './errors.ts';

describe('sqlStateOf()', () => {
  it('reads a pg error', () => {
    expect(sqlStateOf(Object.assign(new Error('x'), { code: '23505' }))).toBe('23505');
    expect(sqlStateOf(Object.assign(new Error('x'), { code: 'TF003' }))).toBe('TF003');
  });

  it('reads the original SQLSTATE behind a Prisma known request error, not the Prisma code', () => {
    const prismaError = Object.assign(new Error('Invalid invocation'), {
      name: 'PrismaClientKnownRequestError',
      code: 'P2034',
      meta: {
        modelName: 'Order',
        driverAdapterError: {
          name: 'DriverAdapterError',
          cause: {
            originalCode: '40001',
            originalMessage: 'order version conflict',
            kind: 'TransactionWriteConflict',
          },
        },
      },
    });
    expect(sqlStateOf(prismaError)).toBe('40001');
  });

  it('follows the cause chain', () => {
    const inner = Object.assign(new Error('inner'), { code: 'TF008' });
    expect(sqlStateOf(new Error('outer', { cause: new Error('middle', { cause: inner }) }))).toBe(
      'TF008',
    );
  });

  it('returns undefined when there is no SQLSTATE', () => {
    expect(sqlStateOf(new Error('plain'))).toBeUndefined();
    expect(sqlStateOf(Object.assign(new Error('x'), { code: 'P2025' }))).toBeUndefined();
    expect(sqlStateOf(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }))).toBeUndefined();
    expect(sqlStateOf(null)).toBeUndefined();
    expect(sqlStateOf('23505')).toBeUndefined();
  });

  it('does not loop forever on a cyclic cause chain', () => {
    const error: { cause?: unknown } = {};
    error.cause = error;
    expect(sqlStateOf(error)).toBeUndefined();
  });

  it('custom codes are unique', () => {
    const custom = Object.values(DB_ERROR_CODES).filter((code) => code.startsWith('TF'));
    expect(new Set(custom).size).toBe(custom.length);
    expect(custom).toHaveLength(16);
  });
});

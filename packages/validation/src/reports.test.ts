import { describe, expect, it } from 'vitest';
import { calendarDateSchema } from './primitives.ts';
import { ANALYTICS_MAX_DAYS, analyticsQuerySchema, auditQuerySchema } from './reports.ts';

const issues = (result: { success: boolean; error?: { issues: { message: string }[] } }) =>
  result.success ? [] : (result.error?.issues.map((issue) => issue.message) ?? []);

describe('calendarDateSchema', () => {
  it('accepts real dates of this century only', () => {
    for (const ok of ['2026-02-28', '2028-02-29', '2000-01-01', '2099-12-31']) {
      expect(calendarDateSchema.safeParse(ok).success, ok).toBe(true);
    }
    for (const bad of [
      '2026-02-30',
      '2026-13-01',
      '0000-01-01',
      '1999-12-31',
      '2100-01-01',
      '26-01-01',
      '2026-1-1',
      '',
    ]) {
      expect(calendarDateSchema.safeParse(bad).success, bad).toBe(false);
    }
  });
});

describe('analyticsQuerySchema', () => {
  it(`allows one to ${String(ANALYTICS_MAX_DAYS)} business days, in order`, () => {
    expect(analyticsQuerySchema.safeParse({ from: '2026-01-01', to: '2026-01-01' }).success).toBe(
      true,
    );
    expect(analyticsQuerySchema.safeParse({ from: '2026-01-01', to: '2026-04-02' }).success).toBe(
      true,
    );
    expect(
      issues(analyticsQuerySchema.safeParse({ from: '2026-01-01', to: '2026-04-03' })),
    ).toEqual(['range_too_long']);
    expect(
      issues(analyticsQuerySchema.safeParse({ from: '2026-01-02', to: '2026-01-01' })),
    ).toContain('from_after_to');
    expect(analyticsQuerySchema.safeParse({ from: '2026-01-01' }).success).toBe(false);
    expect(
      analyticsQuerySchema.safeParse({ from: '2026-01-01', to: '2026-01-02', venueId: 'x' })
        .success,
    ).toBe(false);
  });
});

describe('auditQuerySchema', () => {
  it('takes an action or a family, an entity type and local days', () => {
    expect(auditQuerySchema.parse({})).toEqual({ limit: 25 });
    for (const action of ['product', 'product.price_changed', 'modifier_group.created']) {
      expect(auditQuerySchema.safeParse({ action }).success, action).toBe(true);
    }
    for (const action of ['Product', 'a.b.c', 'x;drop', '.created', 'product.', 'a'.repeat(65)]) {
      expect(auditQuerySchema.safeParse({ action }).success, action).toBe(false);
    }
    expect(auditQuerySchema.safeParse({ entityType: 'modifier_group' }).success).toBe(true);
    expect(auditQuerySchema.safeParse({ entityType: 'table.x' }).success).toBe(false);
    expect(issues(auditQuerySchema.safeParse({ from: '2026-03-02', to: '2026-03-01' }))).toEqual([
      'from_after_to',
    ]);
    expect(auditQuerySchema.safeParse({ from: '2026-03-01' }).success).toBe(true);
  });
});

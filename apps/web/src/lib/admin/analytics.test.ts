import { describe, expect, it } from 'vitest';
import hr from '../../../messages/hr.json' with { type: 'json' };
import {
  AUDIT_FAMILIES,
  PERIOD_PRESETS,
  actionParts,
  addDays,
  busiestHours,
  hourLabel,
  isValidPeriod,
  presetPeriod,
} from './analytics.ts';

const ZAGREB = 'Europe/Zagreb';

describe('periods in business days', () => {
  it('today is the business day: before the cut-off it is still yesterday', () => {
    // 01:30 in Zagreb (summer time) on 7 Oct, cut-off 05:00: business day 6 Oct.
    const night = new Date('2026-10-06T23:30:00Z');
    expect(presetPeriod('today', night, ZAGREB, 300)).toEqual({
      from: '2026-10-06',
      to: '2026-10-06',
    });
    expect(presetPeriod('today', night, ZAGREB, 0)).toEqual({
      from: '2026-10-07',
      to: '2026-10-07',
    });
    expect(presetPeriod('yesterday', night, ZAGREB, 300)).toEqual({
      from: '2026-10-05',
      to: '2026-10-05',
    });
    expect(presetPeriod('last7', night, ZAGREB, 300)).toEqual({
      from: '2026-09-30',
      to: '2026-10-06',
    });
    expect(presetPeriod('last30', night, ZAGREB, 300)).toEqual({
      from: '2026-09-07',
      to: '2026-10-06',
    });
  });

  it('adds days across months, years and leap days', () => {
    expect(addDays('2026-02-28', 1)).toBe('2026-03-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31');
  });

  it('accepts what the API accepts: in order, at most 92 days', () => {
    expect(isValidPeriod({ from: '2026-01-01', to: '2026-01-01' })).toBe(true);
    expect(isValidPeriod({ from: '2026-01-01', to: '2026-04-02' })).toBe(true); // 92 days
    expect(isValidPeriod({ from: '2026-01-01', to: '2026-04-03' })).toBe(false);
    expect(isValidPeriod({ from: '2026-01-02', to: '2026-01-01' })).toBe(false);
    expect(isValidPeriod({ from: '', to: '2026-01-01' })).toBe(false);
  });
});

describe('hours', () => {
  it('names the busiest hours, most orders first, never an empty hour', () => {
    const hours = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      orders: { 8: 5, 9: 7, 17: 7, 22: 1 }[hour] ?? 0,
    }));
    expect(busiestHours(hours)).toEqual([9, 17, 8]);
    expect(busiestHours(hours, 10)).toEqual([9, 17, 8, 22]);
    expect(busiestHours(hours.map((h) => ({ ...h, orders: 0 })))).toEqual([]);
  });

  it('labels an hour as a span, past midnight too', () => {
    expect(hourLabel(9)).toBe('09–10');
    expect(hourLabel(23)).toBe('23–00');
  });
});

describe('audit labels', () => {
  it('splits an action into family and verb', () => {
    expect(actionParts('product.price_changed')).toEqual({
      family: 'product',
      verb: 'price_changed',
    });
    expect(actionParts('odd')).toEqual({ family: 'odd', verb: '' });
  });

  it('every family the filter offers and every action the API records has a Croatian text', () => {
    const audit = hr.admin.audit as unknown as {
      families: Record<string, string>;
      verbs: Record<string, string>;
    };
    for (const family of AUDIT_FAMILIES) expect(audit.families[family], family).toBeTruthy();
    // The venue actions of the API (apps/api: action: '...').
    for (const action of [
      'venue.updated',
      'venue.legal_updated',
      'member.role_changed',
      'member.disabled',
      'member.enabled',
      'member.removed',
      'invitation.created',
      'invitation.revoked',
      'invitation.accepted',
      'table.created',
      'table.updated',
      'table.deleted',
      'floor_plan.created',
      'floor_plan.updated',
      'floor_plan.deleted',
      'floor_plan.draft_saved',
      'floor_plan.draft_discarded',
      'floor_plan.published',
      'floor_plan.unlocked',
      'qr.created',
      'qr.rotated',
      'qr.revoked',
      'category.created',
      'category.updated',
      'category.deleted',
      'product.created',
      'product.updated',
      'product.price_changed',
      'product.deleted',
      'modifier_group.created',
      'modifier.price_changed',
      'media.rights_confirmed',
      'media.uploaded',
      'media.rejected',
      'media.upload_expired',
      'media.deleted',
      'order.created',
      'order.cancelled',
    ]) {
      const { family, verb } = actionParts(action);
      expect(audit.families[family], action).toBeTruthy();
      expect(audit.verbs[verb], action).toBeTruthy();
    }
  });

  it('names every period preset', () => {
    for (const preset of PERIOD_PRESETS) {
      expect(hr.admin.analytics.presets[preset], preset).toBeTruthy();
    }
  });
});

import { businessDate } from '@tableflow/shared';
import { ANALYTICS_MAX_DAYS } from '@tableflow/validation';

export type PeriodPreset = 'today' | 'yesterday' | 'last7' | 'last30';
export const PERIOD_PRESETS: readonly PeriodPreset[] = ['today', 'yesterday', 'last7', 'last30'];

export interface Period {
  readonly from: string;
  readonly to: string;
}

/** Calendar arithmetic on `YYYY-MM-DD` (UTC has no clock changes). */
export function addDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/**
 * A period in BUSINESS days of the venue (its time zone and its cut-off: a
 * bar open after midnight still counts the night to the evening before).
 */
export function presetPeriod(
  preset: PeriodPreset,
  now: Date,
  timeZone: string,
  cutoffMinutes: number,
): Period {
  const today = businessDate(now, timeZone, cutoffMinutes);
  switch (preset) {
    case 'today':
      return { from: today, to: today };
    case 'yesterday': {
      const yesterday = addDays(today, -1);
      return { from: yesterday, to: yesterday };
    }
    case 'last7':
      return { from: addDays(today, -6), to: today };
    case 'last30':
      return { from: addDays(today, -29), to: today };
  }
}

/** A period the API accepts: from <= to and at most ANALYTICS_MAX_DAYS days. */
export function isValidPeriod(period: Period): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(period.from) || !/^\d{4}-\d{2}-\d{2}$/.test(period.to)) {
    return false;
  }
  if (period.from > period.to) return false;
  return addDays(period.from, ANALYTICS_MAX_DAYS - 1) >= period.to;
}

/** The hours with the most orders (at most `count`, none without orders), busiest first. */
export function busiestHours(
  hours: readonly { readonly hour: number; readonly orders: number }[],
  count = 3,
): number[] {
  return hours
    .filter((entry) => entry.orders > 0)
    .sort((a, b) => b.orders - a.orders || a.hour - b.hour)
    .slice(0, count)
    .map((entry) => entry.hour);
}

/** "09–10" for hour 9. */
export function hourLabel(hour: number): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(hour)}–${pad((hour + 1) % 24)}`;
}

/** The audit families the filter offers (the part of an action before the dot). */
export const AUDIT_FAMILIES = [
  'venue',
  'member',
  'invitation',
  'table',
  'qr',
  'category',
  'product',
  'modifier_group',
  'modifier',
  'media',
  'floor_plan',
  'order',
  'guest_session',
] as const;
export type AuditFamily = (typeof AUDIT_FAMILIES)[number];

/** Splits an action into what the page can translate ("product.price_changed"). */
export function actionParts(action: string): { family: string; verb: string } {
  const dot = action.indexOf('.');
  return dot < 0
    ? { family: action, verb: '' }
    : { family: action.slice(0, dot), verb: action.slice(dot + 1) };
}

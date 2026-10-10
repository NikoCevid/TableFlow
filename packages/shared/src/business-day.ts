/**
 * The business day of a venue. A bar that closes at 03:00 has one business
 * day from opening to closing, not two: an order at 01:30 belongs to the
 * evening before. `cutoffMinutes` is the local wall-clock time at which a new
 * business day begins (300 = 05:00).
 *
 * Defined on the LOCAL WALL CLOCK, so the day starts at the same local time on
 * the days the clocks change (and those business days are 23 or 25 hours long).
 */
export const MINUTES_PER_DAY = 1440;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (formatter === undefined) {
    // Throws a RangeError for an unknown time zone: venues are validated on write.
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

/** The local calendar date and wall-clock time of an instant in a time zone. */
export function localDateTime(
  instant: Date,
  timeZone: string,
): { year: number; month: number; day: number; minuteOfDay: number } {
  const parts = Object.fromEntries(
    formatterFor(timeZone)
      .formatToParts(instant)
      .map((part) => [part.type, part.value]),
  );
  const number = (name: string): number => Number(parts[name]);
  return {
    year: number('year'),
    month: number('month'),
    day: number('day'),
    minuteOfDay: number('hour') * 60 + number('minute'),
  };
}

/**
 * The business date (`YYYY-MM-DD`) an instant belongs to: the local date,
 * or the day before when the local time is earlier than the cut-off.
 */
export function businessDate(instant: Date, timeZone: string, cutoffMinutes: number): string {
  if (!Number.isInteger(cutoffMinutes) || cutoffMinutes < 0 || cutoffMinutes >= MINUTES_PER_DAY) {
    throw new RangeError('cutoffMinutes must be an integer in 0..1439');
  }
  const local = localDateTime(instant, timeZone);
  // Calendar arithmetic on a date only: UTC has no clock changes.
  const date = new Date(Date.UTC(local.year, local.month - 1, local.day));
  if (local.minuteOfDay < cutoffMinutes) date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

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

/** The UTC offset of a time zone at an instant, in minutes (wall clock minus UTC). */
function offsetMinutes(instant: Date, timeZone: string): number {
  const local = localDateTime(instant, timeZone);
  const wall = Date.UTC(local.year, local.month - 1, local.day) + local.minuteOfDay * 60_000;
  const utc = Math.floor(instant.getTime() / 60_000) * 60_000;
  return Math.round((wall - utc) / 60_000);
}

/** The longest stretch of wall-clock time any zone repeats when its clocks go back. */
const LONGEST_FALL_BACK_MINUTES = 120;

/**
 * The business date (`YYYY-MM-DD`) an instant belongs to: the local date,
 * or the day before when the local time is earlier than the cut-off.
 *
 * The day begins the FIRST time the local clock reaches the cut-off. When the
 * clocks go back (autumn) a stretch of wall-clock time happens twice; if the
 * cut-off lies in it, the second pass does not jump back to the previous day.
 * Business dates therefore never go backwards as time moves forward.
 */
export function businessDate(instant: Date, timeZone: string, cutoffMinutes: number): string {
  if (!Number.isInteger(cutoffMinutes) || cutoffMinutes < 0 || cutoffMinutes >= MINUTES_PER_DAY) {
    throw new RangeError('cutoffMinutes must be an integer in 0..1439');
  }
  const local = localDateTime(instant, timeZone);
  // Calendar arithmetic on a date only: UTC has no clock changes.
  const date = new Date(Date.UTC(local.year, local.month - 1, local.day));
  if (
    local.minuteOfDay < cutoffMinutes &&
    !cutoffAlreadyReached(instant, timeZone, local, cutoffMinutes)
  ) {
    date.setUTCDate(date.getUTCDate() - 1);
  }
  return date.toISOString().slice(0, 10);
}

/**
 * Whether, earlier on the same local date, the wall clock already showed the
 * cut-off: only possible right after the clocks went back. Checked minute by
 * minute, and only on such a day (the offset is lower now than two hours ago).
 */
function cutoffAlreadyReached(
  instant: Date,
  timeZone: string,
  local: ReturnType<typeof localDateTime>,
  cutoffMinutes: number,
): boolean {
  const before = new Date(instant.getTime() - LONGEST_FALL_BACK_MINUTES * 60_000);
  if (offsetMinutes(before, timeZone) <= offsetMinutes(instant, timeZone)) return false;
  for (let minutes = 1; minutes <= LONGEST_FALL_BACK_MINUTES; minutes += 1) {
    const earlier = localDateTime(new Date(instant.getTime() - minutes * 60_000), timeZone);
    if (earlier.year !== local.year || earlier.month !== local.month || earlier.day !== local.day) {
      return false;
    }
    if (earlier.minuteOfDay >= cutoffMinutes) return true;
  }
  return false;
}

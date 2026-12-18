import { businessDate } from './business-day.ts';

/**
 * The base price (A-225): the price a product had on a reference date, shown to
 * guests beside its price. A date is a calendar day `YYYY-MM-DD` in the venue's
 * time zone, so two of them compare as text.
 *
 * EXTERNAL VALIDATION REQUIRED: whether a QR menu needs it and which reference
 * date applies. Nothing here claims that a menu complies with any rule.
 */
export interface BasePrice {
  readonly gross: number;
  readonly date: string;
}

/** The calendar day of an instant in a time zone (not the business day: no cut-off). */
export function calendarDay(instant: Date, timeZone: string): string {
  return businessDate(instant, timeZone, 0);
}

/**
 * What a product introduced on the reference date or after it gets by itself:
 * its first price, on the day it got it (A-225 B: on the day too). Nothing
 * before the reference date (its base price is entered by hand), and nothing without a price: 0 means "not
 * priced yet" (A-194), never "free", so such a product gets its base price
 * together with its first price.
 */
export function automaticBasePrice(input: {
  readonly priceGross: number;
  readonly introducedOn: string;
  readonly referenceDate: string;
  readonly today: string;
}): BasePrice | null {
  if (input.priceGross === 0 || input.introducedOn < input.referenceDate) return null;
  return { gross: input.priceGross, date: input.today };
}

import type { TransactionClient } from '@tableflow/database';
import { type BasePrice, automaticBasePrice, calendarDay } from '@tableflow/shared';
import { AppError } from '../../common/errors/app-error.ts';
import { invalidField } from './menu-common.ts';

/**
 * The base price (A-225) as the menu services write it. The rules are in
 * @tableflow/shared; here, what they need from the venue and the database's
 * DATE columns (a Date at midnight UTC, never shifted into a time zone).
 */
export const toDay = (date: Date): string => date.toISOString().slice(0, 10);
export const fromDay = (day: string): Date => new Date(`${day}T00:00:00Z`);

export interface BasePriceFields {
  readonly basePriceGross: number | null;
  readonly basePriceDate: string | null;
}

export interface BasePriceVenue {
  readonly timezone: string;
  readonly referenceDate: string;
  /** Today in the venue's time zone. */
  readonly today: string;
}

/** Read under the menu lock, so the reference date cannot change meanwhile. */
export async function basePriceVenue(
  tx: TransactionClient,
  venueId: string,
  now: Date,
): Promise<BasePriceVenue> {
  const venue = await tx.venue.findFirst({
    where: { id: venueId },
    select: { timezone: true, basePriceReferenceDate: true },
  });
  if (venue === null) throw new AppError('NOT_FOUND');
  return {
    timezone: venue.timezone,
    referenceDate: toDay(venue.basePriceReferenceDate),
    today: calendarDay(now, venue.timezone),
  };
}

const fieldsOf = (base: BasePrice | null): BasePriceFields => ({
  basePriceGross: base?.gross ?? null,
  basePriceDate: base?.date ?? null,
});

/** What a product made (or first priced) now gets by itself. */
export function automatic(
  venue: BasePriceVenue,
  priceGross: number,
  introducedAt: Date,
): BasePriceFields {
  return fieldsOf(
    automaticBasePrice({
      priceGross,
      introducedOn: calendarDay(introducedAt, venue.timezone),
      referenceDate: venue.referenceDate,
      today: venue.today,
    }),
  );
}

/**
 * A base price entered by hand. A field left out keeps what the product has; a
 * price without any date gets the venue's reference date; a price of null
 * removes both. Never in the future.
 */
export function chosen(
  venue: BasePriceVenue,
  current: BasePriceFields,
  input: {
    readonly basePriceGross?: number | null | undefined;
    readonly basePriceDate?: string | null | undefined;
  },
): BasePriceFields {
  const gross = input.basePriceGross === undefined ? current.basePriceGross : input.basePriceGross;
  if (gross === null) {
    if (input.basePriceDate !== undefined && input.basePriceDate !== null) {
      throw invalidField('basePriceGross', 'required');
    }
    return { basePriceGross: null, basePriceDate: null };
  }
  if (input.basePriceDate === null) throw invalidField('basePriceDate', 'required');
  const date = input.basePriceDate ?? current.basePriceDate ?? venue.referenceDate;
  if (date > venue.today) throw invalidField('basePriceDate', 'in_future');
  return { basePriceGross: gross, basePriceDate: date };
}

export const sameBasePrice = (a: BasePriceFields, b: BasePriceFields): boolean =>
  a.basePriceGross === b.basePriceGross && a.basePriceDate === b.basePriceDate;

/** The columns of a product. */
export const basePriceColumns = (fields: BasePriceFields) => ({
  basePriceGross: fields.basePriceGross,
  basePriceDate: fields.basePriceDate === null ? null : fromDay(fields.basePriceDate),
});

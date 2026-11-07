import { Inject, Injectable } from '@nestjs/common';
import { averageMinorUnits } from '@tableflow/shared';
import {
  ANALYTICS_TOP_PRODUCTS,
  type AnalyticsQuery,
  type AnalyticsView,
} from '@tableflow/validation';
import type { StaffPrincipal } from '../../common/http/request-context.ts';
import { Db } from '../../infra/db/db.service.ts';

const HOURS = 24;

/** A business date (`YYYY-MM-DD`) as the Date Prisma uses for DATE columns. */
const asDate = (value: string) => new Date(`${value}T00:00:00Z`);
const asText = (value: Date) => value.toISOString().slice(0, 10);

/** Every date from `from` to `to`, inclusive. */
export function datesBetween(from: string, to: string): string[] {
  const dates: string[] = [];
  for (let day = asDate(from); day <= asDate(to); day = new Date(day.getTime() + 86_400_000)) {
    dates.push(asText(day));
  }
  return dates;
}

/**
 * Basic analytics of a venue over business days, read from the aggregates
 * the worker keeps (worker_analytics_rollup). Never computed from the orders
 * here: a report must not load the order path. A day changed since its last
 * computation is reported as `pending`.
 *
 * Amounts are informative sums of order totals (minor units): not receipts,
 * not turnover for tax purposes.
 */
@Injectable()
export class AnalyticsService {
  constructor(@Inject(Db) private readonly db: Db) {}

  get(principal: StaffPrincipal, query: AnalyticsQuery): Promise<AnalyticsView> {
    const venueId = principal.venueId;
    const range = { gte: asDate(query.from), lte: asDate(query.to) };
    return this.db.snapshot({ venueId, userId: principal.userId }, async (tx) => {
      const venue = await tx.venue.findUniqueOrThrow({
        where: { id: venueId },
        select: { currency: true },
      });
      const days = await tx.analyticsDaily.findMany({
        where: { venueId, businessDate: range },
        orderBy: { businessDate: 'asc' },
      });
      const hours = await tx.analyticsHourly.groupBy({
        by: ['hour'],
        where: { venueId, businessDate: range },
        _sum: { orders: true },
      });
      const products = await tx.analyticsProduct.groupBy({
        by: ['productId'],
        where: { venueId, businessDate: range },
        _sum: { quantity: true, totalGross: true },
      });
      const pending = await tx.analyticsDirtyDay.count({
        where: { venueId, businessDate: range },
      });

      const ranked = products
        .map((row) => ({
          productId: row.productId,
          quantity: row._sum.quantity ?? 0,
          totalGross: Number(row._sum.totalGross ?? 0n),
        }))
        .sort(
          (a, b) =>
            b.quantity - a.quantity ||
            b.totalGross - a.totalGross ||
            a.productId.localeCompare(b.productId),
        )
        .slice(0, ANALYTICS_TOP_PRODUCTS);
      // The name each product had in its latest day of the period.
      const names = new Map<string, string>();
      if (ranked.length > 0) {
        const latest = await tx.analyticsProduct.findMany({
          where: {
            venueId,
            businessDate: range,
            productId: { in: ranked.map((p) => p.productId) },
          },
          orderBy: [{ productId: 'asc' }, { businessDate: 'desc' }],
          distinct: ['productId'],
          select: { productId: true, productName: true },
        });
        for (const row of latest) names.set(row.productId, row.productName);
      }

      const byDate = new Map(days.map((day) => [asText(day.businessDate), day]));
      const totals = days.reduce(
        (acc, day) => ({
          placed: acc.placed + day.ordersPlaced,
          cancelled: acc.cancelled + day.ordersCancelled,
          delivered: acc.delivered + day.ordersDelivered,
          accepted: acc.accepted + day.ordersAccepted,
          gross: acc.gross + Number(day.totalGross),
        }),
        { placed: 0, cancelled: 0, delivered: 0, accepted: 0, gross: 0 },
      );
      const perHour = new Map(hours.map((row) => [row.hour, row._sum.orders ?? 0]));
      const computedAt = days.reduce<Date | null>(
        (latest, day) => (latest === null || day.computedAt > latest ? day.computedAt : latest),
        null,
      );

      return {
        from: query.from,
        to: query.to,
        currency: days.at(-1)?.currency ?? venue.currency,
        ordersPlaced: totals.placed,
        ordersCancelled: totals.cancelled,
        ordersDelivered: totals.delivered,
        ordersAccepted: totals.accepted,
        totalGross: totals.gross,
        averageGross: averageMinorUnits(totals.gross, totals.accepted),
        topProducts: ranked.map((product) => ({
          productId: product.productId,
          name: names.get(product.productId) ?? '',
          quantity: product.quantity,
          totalGross: product.totalGross,
        })),
        hours: Array.from({ length: HOURS }, (_, hour) => ({
          hour,
          orders: perHour.get(hour) ?? 0,
        })),
        days: datesBetween(query.from, query.to).map((date) => {
          const day = byDate.get(date);
          return {
            businessDate: date,
            ordersPlaced: day?.ordersPlaced ?? 0,
            ordersCancelled: day?.ordersCancelled ?? 0,
            totalGross: Number(day?.totalGross ?? 0n),
          };
        }),
        computedAt: computedAt?.toISOString() ?? null,
        pending: pending > 0,
      };
    });
  }
}

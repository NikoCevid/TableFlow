import type { Prisma, TransactionClient } from '@tableflow/database';

/**
 * What an audit entry is about, as it was called when it happened (A-223, 5):
 * the owner's log reads "Stol 3", "narudžba #12", "Espresso" from the entry
 * itself, also once the table is renamed or the product deleted. Stored under
 * `subject` in the entry's `after` (or `before`, for a deletion). Names of
 * things only: never a person's name or a guest's words.
 */

/** "Stol 3" (· its name), from the table as it is now, in this transaction. */
export async function tableSubject(
  tx: TransactionClient,
  venueId: string,
  tableId: string,
): Promise<Prisma.InputJsonObject> {
  const table = await tx.table.findFirst({
    where: { id: tableId, venueId },
    select: { number: true, name: true },
  });
  return table === null ? {} : { table: { number: table.number, name: table.name } };
}

/** "Narudžba #12 · Stol 3", from the order and its table, in this transaction. */
export async function orderSubject(
  tx: TransactionClient,
  venueId: string,
  orderId: string,
): Promise<Prisma.InputJsonObject> {
  const order = await tx.order.findFirst({
    where: { id: orderId, venueId },
    select: { number: true, table: { select: { number: true, name: true } } },
  });
  return order === null
    ? {}
    : { order: order.number, table: { number: order.table.number, name: order.table.name } };
}

import { ORDER_STATUSES } from '@tableflow/types';
import type { OrderStatus } from '../api.ts';

export const ORDERS_PAGE_SIZE = 50;

/** The filters of the admin order list ('' = not filtered). */
export interface OrderFilters {
  readonly status: OrderStatus | '';
  /** Only orders waiting to be accepted (whatever status is chosen). */
  readonly unaccepted: boolean;
  readonly businessDate: string;
  readonly tableId: string;
}

export const NO_ORDER_FILTERS: OrderFilters = {
  status: '',
  unaccepted: false,
  businessDate: '',
  tableId: '',
};

export function isOrderStatus(value: string): value is OrderStatus {
  return (ORDER_STATUSES as readonly string[]).includes(value);
}

/** The orders query of a filter set: only what is set (the API validates it again). */
export function ordersQuery(filters: OrderFilters, cursor: string | null) {
  return {
    limit: ORDERS_PAGE_SIZE,
    ...(filters.unaccepted
      ? { status: 'PENDING' as const }
      : filters.status === ''
        ? {}
        : { status: filters.status }),
    ...(filters.businessDate === '' ? {} : { businessDate: filters.businessDate }),
    ...(filters.tableId === '' ? {} : { tableId: filters.tableId }),
    ...(cursor === null ? {} : { cursor }),
  };
}

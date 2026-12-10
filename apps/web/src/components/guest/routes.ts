export const GUEST_ROUTES = {
  menu: '/menu',
  cart: '/cart',
  orders: '/orders',
  order: (orderId: string) => `/orders/${encodeURIComponent(orderId)}`,
} as const;

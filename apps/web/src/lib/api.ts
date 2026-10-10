import { type TableFlowClient, call, createApiClient, type paths } from '@tableflow/api-client';
import { parseApiOrigin } from './env.ts';

type Json<T> = T extends { content: { 'application/json': infer B } } ? B : never;

export type Me = Json<paths['/api/v1/auth/me']['get']['responses']['200']>;
export type Membership = Me['memberships'][number];
export type Venue = Json<paths['/api/v1/venues/{venueId}']['get']['responses']['200']>;
export type StaffOrder = Json<
  paths['/api/v1/venues/{venueId}/orders/{orderId}']['get']['responses']['200']
>;
export type OrderStatus = StaffOrder['status'];
/** What a staff member can move an order to (an order is only ever created PENDING). */
export type TransitionTarget = Exclude<OrderStatus, 'PENDING'>;

export const isTransitionTarget = (status: OrderStatus): status is TransitionTarget =>
  status !== 'PENDING';
export type OrderPage = Json<paths['/api/v1/venues/{venueId}/orders']['get']['responses']['200']>;
export type EventPage = Json<paths['/api/v1/venues/{venueId}/events']['get']['responses']['200']>;
export type RealtimeEvent = EventPage['events'][number];
export type MfaEnrollment = Json<
  paths['/api/v1/auth/mfa/enroll/start']['post']['responses']['200']
>;
export type TransitionResult = Json<
  paths['/api/v1/venues/{venueId}/orders/{orderId}/transitions']['post']['responses']['200']
>;

export const API_ORIGIN = parseApiOrigin(process.env.NEXT_PUBLIC_API_ORIGIN);

let client: TableFlowClient | undefined;

/** The one API client of the browser. Every call carries the session cookie. */
export function api(): TableFlowClient {
  client ??= createApiClient(API_ORIGIN);
  return client;
}

export { call };

/** The ETag form of an order version, for If-Match. */
export const ifMatch = (version: number) => `"${String(version)}"`;

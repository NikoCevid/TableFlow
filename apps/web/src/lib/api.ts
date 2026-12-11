import {
  type TableFlowClient,
  call,
  callWithResponse,
  createApiClient,
  type paths,
} from '@tableflow/api-client';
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
/** "Dovršeno" for a table (A-212 C). */
export type TableFinish = Json<
  paths['/api/v1/venues/{venueId}/tables/{tableId}/finish']['post']['responses']['200']
>;

export type GuestSession = Json<paths['/api/v1/guest/session']['get']['responses']['200']>;
/** Who runs the venue the guest is at (A-218: the privacy page). */
export type GuestVenue = Json<paths['/api/v1/guest/venue']['get']['responses']['200']>;
export type GuestMenu = Json<paths['/api/v1/guest/menu']['get']['responses']['200']>;
export type GuestCategory = GuestMenu['categories'][number];
export type GuestProduct = GuestCategory['products'][number];
export type GuestModifierGroup = GuestProduct['modifierGroups'][number];
export type GuestOrder = Json<paths['/api/v1/guest/orders/{orderId}']['get']['responses']['200']>;
export type GuestOrderRequest = NonNullable<
  paths['/api/v1/guest/orders']['post']['requestBody']
>['content']['application/json'];

export type TableView = Json<
  paths['/api/v1/venues/{venueId}/tables/{tableId}']['get']['responses']['200']
>;
export type TableQr = Json<
  paths['/api/v1/venues/{venueId}/tables/{tableId}/qr']['get']['responses']['200']
>;
export type NewQrCode = Json<
  paths['/api/v1/venues/{venueId}/tables/{tableId}/qr/rotate']['post']['responses']['201']
>;
export type StaffMenu = Json<paths['/api/v1/venues/{venueId}/menu']['get']['responses']['200']>;
export type CategoryView = StaffMenu['categories'][number];
export type ProductView = StaffMenu['products'][number];
export type ModifierGroupView = StaffMenu['modifierGroups'][number];
export type ModifierView = ModifierGroupView['modifiers'][number];
export type MediaView = Json<
  paths['/api/v1/venues/{venueId}/media/{mediaId}']['get']['responses']['200']
>;
export type AnnouncedUpload = Json<
  paths['/api/v1/venues/{venueId}/media']['post']['responses']['201']
>;
export type MemberView = Json<
  paths['/api/v1/venues/{venueId}/members']['get']['responses']['200']
>[number];
export type InvitationView = Json<
  paths['/api/v1/venues/{venueId}/invitations']['get']['responses']['200']
>[number];
export type PlatformVenue = Json<
  paths['/api/v1/platform/venues']['get']['responses']['200']
>[number];
/** The platform's product catalogue (A-194). */
export type CatalogView = Json<paths['/api/v1/platform/catalog']['get']['responses']['200']>;
export type CatalogCategory = CatalogView['categories'][number];
export type CatalogItem = CatalogView['items'][number];
export type AnnouncedCatalogImage = Json<
  paths['/api/v1/platform/catalog/images']['post']['responses']['201']
>;
export type CatalogImage = AnnouncedCatalogImage['image'];
export type VenueCatalog = Json<
  paths['/api/v1/platform/venues/{venueId}/menu/catalog']['get']['responses']['200']
>;
export type VenueCatalogItem = VenueCatalog['items'][number];
export type CatalogImported = Json<
  paths['/api/v1/platform/venues/{venueId}/menu/catalog-import']['post']['responses']['201']
>;

export const API_ORIGIN = parseApiOrigin(process.env.NEXT_PUBLIC_API_ORIGIN);

let client: TableFlowClient | undefined;

/** The one API client of the browser. Every call carries the session cookie. */
export function api(): TableFlowClient {
  client ??= createApiClient(API_ORIGIN);
  return client;
}

export { call, callWithResponse };

/** The ETag form of an order version, for If-Match. */
export const ifMatch = (version: number) => `"${String(version)}"`;

export type AnalyticsView = Json<
  paths['/api/v1/venues/{venueId}/analytics']['get']['responses']['200']
>;
export type AuditPage = Json<paths['/api/v1/venues/{venueId}/audit']['get']['responses']['200']>;
export type AuditEntry = AuditPage['items'][number];

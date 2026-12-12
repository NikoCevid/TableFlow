import { canAdminister } from './admin/permissions.ts';
import type { Me } from './api.ts';

/** Where a signed-in (or half signed-in) staff user belongs right now. */
export type StaffStep = 'mfa-verify' | 'mfa-setup' | 'ready';

export function stepFor(me: Pick<Me, 'mfa'>): StaffStep {
  switch (me.mfa.state) {
    case 'VERIFICATION_REQUIRED':
      return 'mfa-verify';
    case 'ENROLLMENT_REQUIRED':
      return 'mfa-setup';
    case 'NOT_REQUIRED':
    case 'VERIFIED':
      return 'ready';
  }
}

export const ROUTES = {
  login: '/login',
  mfaVerify: '/login/mfa',
  mfaSetup: '/mfa/setup',
  venues: '/venues',
  /** The list, saying that access to the venue just opened has ended. */
  venuesAccessEnded: '/venues?access=ended',
  account: '/account',
  platform: '/platform',
  /** "Dodaj kafić": the platform's wizard (A-190). */
  platformNew: '/platform/new',
  /** The platform's product catalogue (A-194). */
  platformCatalog: '/platform/catalog',
  /** The platform's workspace of one venue (A-188). */
  platformVenue: (venueId: string) => `/platform/venues/${encodeURIComponent(venueId)}`,
  forgotPassword: '/forgot-password',
  orders: (venueId: string) => `/venues/${encodeURIComponent(venueId)}/orders`,
  /** A venue's administration (its overview). */
  venueAdmin: (venueId: string) => `/venues/${encodeURIComponent(venueId)}/admin`,
  floorPlan: (venueId: string) => `/venues/${encodeURIComponent(venueId)}/floor-plan`,
  floorPlanEditor: (venueId: string) =>
    `/platform/venues/${encodeURIComponent(venueId)}/floor-plans`,
} as const;

/** The legal pages (A-218): open to anyone, the same address in both languages. */
export const LEGAL_ROUTES = { privacy: '/privatnost', terms: '/uvjeti' } as const;

/** What deciding a user's home reads of a membership. */
export type HomeMembership = Pick<
  Me['memberships'][number],
  'venueId' | 'venueStatus' | 'roles' | 'permissions'
>;

/**
 * Where a signed-in user starts (A-212, A-214 2):
 *  - a platform administrator is never a member of a venue (A-195): the
 *    platform's list of every venue;
 *  - a member of exactly one venue (and it is open) has nothing to choose:
 *    straight to it. An owner goes to the administration (an owner who is
 *    also a waiter too: the administration has the way to the board); a
 *    waiter goes to the board;
 *  - everyone else (several venues, none, or the one venue closed) chooses
 *    on "Odaberite lokal".
 */
export function homeFor(me: {
  readonly user: Pick<Me['user'], 'isPlatformAdmin'>;
  readonly memberships: readonly HomeMembership[];
}): string {
  if (me.user.isPlatformAdmin) return ROUTES.platform;
  return singleVenueHome(me.memberships) ?? ROUTES.venues;
}

/** The one venue's page for a member of exactly one open venue; null otherwise. */
export function singleVenueHome(memberships: readonly HomeMembership[]): string | null {
  if (memberships.length !== 1) return null;
  const only = memberships[0];
  if (only?.venueStatus !== 'ACTIVE') return null;
  if (canAdminister(only)) return ROUTES.venueAdmin(only.venueId);
  if (only.roles.includes('WAITER')) return ROUTES.orders(only.venueId);
  return null;
}

/**
 * "Lokali" in the header (A-213): only for someone with a choice to make, a
 * member of more than one venue; a platform administrator's is the console.
 */
export function showsVenuesLink(me: {
  readonly user: Pick<Me['user'], 'isPlatformAdmin'>;
  readonly memberships: readonly unknown[];
}): boolean {
  return me.user.isPlatformAdmin || me.memberships.length > 1;
}

/**
 * The header's way to the waiter's board, from the administration (A-213):
 * only for someone who holds WAITER in that venue, an owner too when the
 * platform made them a waiter as well (A-213 B16). The platform never sees
 * orders.
 */
export function showsBoardLink(roles: Me['memberships'][number]['roles'] | null): boolean {
  return roles?.includes('WAITER') ?? false;
}

export function routeForStep(
  step: StaffStep,
  next: string | null,
  home: string = ROUTES.venues,
): string {
  switch (step) {
    case 'mfa-verify':
      return withNext(ROUTES.mfaVerify, next);
    case 'mfa-setup':
      return withNext(ROUTES.mfaSetup, next);
    case 'ready':
      return safeNextPath(next) ?? home;
  }
}

export function withNext(path: string, next: string | null): string {
  const safe = safeNextPath(next);
  return safe === null ? path : `${path}?next=${encodeURIComponent(safe)}`;
}

/**
 * A `?next=` value is only ever a path of THIS site: never another origin,
 * a protocol-relative URL (`//evil`), a backslash trick or a script URL.
 */
export function safeNextPath(next: string | null | undefined): string | null {
  if (next === null || next === undefined) return null;
  if (!next.startsWith('/') || next.startsWith('//') || next.includes('\\')) return null;
  // Control characters (tabs and newlines are dropped by URL parsers).
  for (const char of next) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return null;
  }
  try {
    const url = new URL(next, 'https://tableflow.invalid');
    if (url.origin !== 'https://tableflow.invalid') return null;
    // The sign-in pages themselves are not a destination.
    if (url.pathname === ROUTES.login || url.pathname.startsWith(`${ROUTES.login}/`)) return null;
    if (url.pathname === ROUTES.mfaSetup) return null;
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
}

/** Where the logo of a legal page leads, and what it says (A-223, 2). */
export type LegalHomeKind = 'guest' | 'board' | 'admin' | 'platform' | 'venues' | 'signIn';

/**
 * The logo on a legal page goes home (A-223, 2). Decided only from the
 * session the API answered for (`me`, or null when there is no staff
 * session), never from the address: no parameter can send anyone elsewhere.
 *  - a platform administrator: the platform's list;
 *  - an owner: the administration; a waiter: the board (its plan);
 *  - a member of several venues: the list to choose from;
 *  - a half signed-in user: the second factor they still owe;
 *  - nobody signed in: the guest's menu, which shows the table's menu while
 *    the guest's session lasts and "Skenirajte QR kod" when it does not.
 */
export function legalHome(
  me: {
    readonly user: Pick<Me['user'], 'isPlatformAdmin'>;
    readonly memberships: readonly HomeMembership[];
    readonly mfa: Pick<Me, 'mfa'>['mfa'];
  } | null,
): {
  readonly href: string;
  readonly kind: LegalHomeKind;
} {
  if (me === null) return { href: GUEST_MENU, kind: 'guest' };
  const step = stepFor(me);
  if (step !== 'ready') return { href: routeForStep(step, null), kind: 'signIn' };
  const href = homeFor(me);
  if (href === ROUTES.platform) return { href, kind: 'platform' };
  if (href === ROUTES.venues) return { href, kind: 'venues' };
  return { href, kind: href.endsWith('/admin') ? 'admin' : 'board' };
}

/** The guest's menu (components/guest/routes.ts; repeated here to keep lib free of components). */
const GUEST_MENU = '/menu';

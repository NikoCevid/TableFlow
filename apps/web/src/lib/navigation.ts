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
  floorPlan: (venueId: string) => `/venues/${encodeURIComponent(venueId)}/floor-plan`,
  floorPlanEditor: (venueId: string) =>
    `/platform/venues/${encodeURIComponent(venueId)}/floor-plans`,
} as const;

/**
 * Where a signed-in user starts (A-212): a platform administrator is never a
 * member of a venue (A-195), so "Lokali" means the platform's list of every
 * venue; everyone else, the venues they are a member of.
 */
export function homeFor(me: { readonly user: Pick<Me['user'], 'isPlatformAdmin'> }): string {
  return me.user.isPlatformAdmin ? ROUTES.platform : ROUTES.venues;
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

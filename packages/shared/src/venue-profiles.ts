import type { AcceptanceMode } from '@tableflow/types';

/**
 * Venue types and their profiles (A-205). The ONLY place where "what a type
 * of venue gets" is defined, like permissions.ts for roles.
 *
 * A venue's type is the name of a profile, applied ONCE when the venue is
 * created: its features (rows of `venue_features`) and its default settings
 * (the venue's own columns, editable afterwards). **Code checks a feature,
 * never the type**: the type only names itself (the wizard, the platform's
 * settings). `scripts/venue-type-usage.test.ts` holds the files that may
 * read it.
 *
 * venue-profiles.test.ts holds an inline snapshot of every profile; that
 * snapshot is the reviewed specification.
 */
export const VENUE_TYPES = ['CAFE_BAR', 'RESTAURANT'] as const;
export type VenueType = (typeof VENUE_TYPES)[number];

/** Mirrored by the CHECK of `venue_features.feature` (a database test compares them). */
export const VENUE_FEATURES = [
  'kitchen_flow',
  'stations',
  'allergens',
  'time_availability',
] as const;
export type VenueFeature = (typeof VENUE_FEATURES)[number];

/**
 * Whether a feature works yet. `planned`: it can be on (it is stored, shown
 * as "uskoro"), but nothing in the product reads it. The phase that builds a
 * feature makes it `available` and decides, before shipping, what happens to
 * the venues that already have it on (A-205, "Phase 1 as built").
 */
export const FEATURE_STATUS: Readonly<Record<VenueFeature, 'planned' | 'available'>> = {
  // A-205 phase 2 (2a to 2e built): the platform turns them on per restaurant.
  kitchen_flow: 'available',
  stations: 'available',
  allergens: 'planned',
  time_availability: 'planned',
};

/**
 * Available features that only the PLATFORM turns on, per venue (A-205 phase
 * 2e): never a profile, at creation or later. A kitchen works once its tablet
 * is paired; nothing starts working silently.
 */
export const FEATURES_TURNED_ON_BY_PLATFORM: readonly VenueFeature[] = ['kitchen_flow', 'stations'];

/** Whether applying a profile turns this feature on: available, and not the platform's own call. */
export function appliedByProfile(feature: VenueFeature): boolean {
  return (
    FEATURE_STATUS[feature] === 'available' && !FEATURES_TURNED_ON_BY_PLATFORM.includes(feature)
  );
}

/** A feature needs these on: turning it on needs them, turning them off needs it off. */
export const FEATURE_REQUIRES: Readonly<Record<VenueFeature, readonly VenueFeature[]>> = {
  kitchen_flow: [],
  stations: ['kitchen_flow'],
  allergens: [],
  time_availability: [],
};

/**
 * Features that decide how orders move. Turning one off waits until the
 * venue has no order in play (A-205). The others hold no order state.
 */
export const FEATURES_WITH_ORDER_STATE: readonly VenueFeature[] = ['kitchen_flow', 'stations'];

/** The settings a profile sets when a venue is created (its own columns afterwards). */
export interface VenueDefaults {
  readonly acceptanceMode: AcceptanceMode;
  readonly unacknowledgedAlertSeconds: number;
  readonly guestSessionTtlMinutes: number;
  readonly businessDayCutoffMinutes: number;
}

export interface VenueProfile {
  readonly features: readonly VenueFeature[];
  readonly defaults: VenueDefaults;
}

export const VENUE_PROFILES: Readonly<Record<VenueType, VenueProfile>> = {
  // Exactly today's venue: no feature, the columns' own defaults.
  CAFE_BAR: {
    features: [],
    defaults: {
      acceptanceMode: 'MANUAL',
      unacknowledgedAlertSeconds: 60,
      guestSessionTtlMinutes: 180,
      businessDayCutoffMinutes: 300,
    },
  },
  // Meals last longer than a coffee: guests stay signed in for 4 hours.
  RESTAURANT: {
    features: ['kitchen_flow', 'stations', 'allergens', 'time_availability'],
    defaults: {
      acceptanceMode: 'MANUAL',
      unacknowledgedAlertSeconds: 60,
      guestSessionTtlMinutes: 240,
      businessDayCutoffMinutes: 300,
    },
  },
};

export function isVenueType(value: unknown): value is VenueType {
  return typeof value === 'string' && (VENUE_TYPES as readonly string[]).includes(value);
}

export function isVenueFeature(value: unknown): value is VenueFeature {
  return typeof value === 'string' && (VENUE_FEATURES as readonly string[]).includes(value);
}

export function profileOf(type: VenueType): VenueProfile {
  return VENUE_PROFILES[type];
}

/** Features in catalogue order. */
export function sortFeatures(features: Iterable<VenueFeature>): VenueFeature[] {
  const set = new Set(features);
  return VENUE_FEATURES.filter((feature) => set.has(feature));
}

/**
 * Why `features` is not a valid set: each feature that is on without
 * something it requires, as `[feature, required]`. Empty when valid.
 */
export function missingRequirements(
  features: Iterable<VenueFeature>,
): readonly (readonly [VenueFeature, VenueFeature])[] {
  const set = new Set(features);
  return sortFeatures(set).flatMap((feature) =>
    FEATURE_REQUIRES[feature]
      .filter((required) => !set.has(required))
      .map((required) => [feature, required] as const),
  );
}

/** What turning the venue's features into `type`'s profile changes. */
export function profileChanges(
  current: Iterable<VenueFeature>,
  type: VenueType,
): { readonly enable: readonly VenueFeature[]; readonly disable: readonly VenueFeature[] } {
  const now = new Set(current);
  const target = new Set(VENUE_PROFILES[type].features);
  return {
    enable: sortFeatures([...target].filter((feature) => !now.has(feature))),
    disable: sortFeatures([...now].filter((feature) => !target.has(feature))),
  };
}

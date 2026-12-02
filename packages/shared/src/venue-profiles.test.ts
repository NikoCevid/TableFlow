import { describe, expect, it } from 'vitest';
import {
  FEATURES_TURNED_ON_BY_PLATFORM,
  FEATURE_REQUIRES,
  FEATURE_STATUS,
  FEATURES_WITH_ORDER_STATE,
  VENUE_FEATURES,
  VENUE_PROFILES,
  VENUE_TYPES,
  appliedByProfile,
  isVenueFeature,
  isVenueType,
  missingRequirements,
  profileChanges,
} from './venue-profiles.ts';

describe('venue profiles (A-205)', () => {
  /**
   * REVIEWED SPECIFICATION. What each type of venue gets when it is created.
   * Never update it with `-u` without a deliberate review.
   */
  it('match the approved profiles', () => {
    expect(VENUE_PROFILES).toMatchInlineSnapshot(`
      {
        "CAFE_BAR": {
          "defaults": {
            "acceptanceMode": "MANUAL",
            "businessDayCutoffMinutes": 300,
            "guestSessionTtlMinutes": 180,
            "unacknowledgedAlertSeconds": 60,
          },
          "features": [],
        },
        "RESTAURANT": {
          "defaults": {
            "acceptanceMode": "MANUAL",
            "businessDayCutoffMinutes": 300,
            "guestSessionTtlMinutes": 240,
            "unacknowledgedAlertSeconds": 60,
          },
          "features": [
            "kitchen_flow",
            "stations",
            "allergens",
            "time_availability",
          ],
        },
      }
    `);
  });

  it('match the approved features, their requirements and status', () => {
    expect({
      VENUE_TYPES,
      VENUE_FEATURES,
      FEATURE_REQUIRES,
      FEATURE_STATUS,
      FEATURES_WITH_ORDER_STATE,
    }).toMatchInlineSnapshot(`
      {
        "FEATURES_WITH_ORDER_STATE": [
          "kitchen_flow",
          "stations",
        ],
        "FEATURE_REQUIRES": {
          "allergens": [],
          "kitchen_flow": [],
          "stations": [
            "kitchen_flow",
          ],
          "time_availability": [],
        },
        "FEATURE_STATUS": {
          "allergens": "planned",
          "kitchen_flow": "available",
          "stations": "available",
          "time_availability": "planned",
        },
        "VENUE_FEATURES": [
          "kitchen_flow",
          "stations",
          "allergens",
          "time_availability",
        ],
        "VENUE_TYPES": [
          "CAFE_BAR",
          "RESTAURANT",
        ],
      }
    `);
  });

  it("a café is exactly today's venue: no feature", () => {
    expect(VENUE_PROFILES.CAFE_BAR.features).toEqual([]);
  });

  it('every profile is a valid set of features, in catalogue order', () => {
    for (const type of VENUE_TYPES) {
      const features = VENUE_PROFILES[type].features;
      expect(missingRequirements(features), type).toEqual([]);
      expect([...features], type).toEqual(VENUE_FEATURES.filter((f) => features.includes(f)));
    }
  });

  it('requirements: stations needs the kitchen flow', () => {
    expect(missingRequirements(['stations'])).toEqual([['stations', 'kitchen_flow']]);
    expect(missingRequirements(['stations', 'kitchen_flow'])).toEqual([]);
    expect(missingRequirements([])).toEqual([]);
  });

  it('the changes that turn a venue into a profile', () => {
    expect(profileChanges([], 'RESTAURANT')).toEqual({
      enable: ['kitchen_flow', 'stations', 'allergens', 'time_availability'],
      disable: [],
    });
    expect(profileChanges(['allergens', 'stations', 'kitchen_flow'], 'CAFE_BAR')).toEqual({
      enable: [],
      disable: ['kitchen_flow', 'stations', 'allergens'],
    });
    expect(profileChanges(['allergens'], 'RESTAURANT').disable).toEqual([]);
  });

  it('guards are strict', () => {
    expect(isVenueType('CAFE_BAR')).toBe(true);
    expect(isVenueType('cafe_bar')).toBe(false);
    expect(isVenueType('PIZZERIA')).toBe(false);
    expect(isVenueFeature('stations')).toBe(true);
    expect(isVenueFeature('printer')).toBe(false);
    expect(isVenueFeature(undefined)).toBe(false);
  });
});

describe("the kitchen's features (A-205 phase 2e)", () => {
  it('are available, and only the platform turns them on: never a profile', () => {
    expect(FEATURES_TURNED_ON_BY_PLATFORM).toEqual(['kitchen_flow', 'stations']);
    expect(VENUE_PROFILES.RESTAURANT.features.filter(appliedByProfile)).toEqual([]);
    expect(appliedByProfile('kitchen_flow')).toBe(false);
  });
});

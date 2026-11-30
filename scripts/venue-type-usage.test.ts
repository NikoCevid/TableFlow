import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * A-205: code checks a FEATURE, never the venue's type. The type is the name
 * of a profile applied once at creation; behaviour that depends on it would
 * fork the product by type.
 *
 * This test lists every source file that mentions the type (the column, the
 * field, the constants or a type's name). The list is REVIEWED: a new file in
 * it needs a reason, and "it behaves differently for restaurants" is not one;
 * that is a feature.
 */
const ALLOWED: Readonly<Record<string, string>> = {
  'packages/shared/src/venue-profiles.ts': 'the profiles themselves',
  'packages/validation/src/venue.ts': 'the API contract: creating a venue with a type, changing it',
  'packages/validation/src/responses.ts': 'the API contract: a venue names its type',
  'packages/api-client/src/schema.ts': 'generated from the API contract',
  'apps/api/src/modules/venues/venues.service.ts':
    'applies the profile at creation; the platform changes the type',
  'apps/api/src/modules/venues/venues.controller.ts': 'the route that changes the type',
  'apps/api/src/infra/db/db.service.ts': 'calls platform_set_venue_type()',
  'apps/web/src/components/platform/venue-wizard.tsx': "the wizard's first step: choosing the type",
  'apps/web/src/components/platform/venue-profile-section.tsx':
    "the platform's settings: the type and the features",
};

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SCANNED = ['apps', 'packages'];
const MENTION = /venue_?[Tt]ype|VENUE_TYPES|VenueType|VENUE_PROFILES|CAFE_BAR|RESTAURANT/;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'generated' || name.startsWith('.')) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      out.push(...sourceFiles(path));
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(path);
    }
  }
  return out;
}

/** Source code only: each app's and package's `src`. */
function srcDirs(): string[] {
  return SCANNED.flatMap((top) =>
    readdirSync(join(ROOT, top))
      .map((name) => join(ROOT, top, name, 'src'))
      .filter((path) => {
        try {
          return statSync(path).isDirectory();
        } catch {
          return false;
        }
      }),
  );
}

describe('the venue type is read only where it names itself (A-205)', () => {
  it('only the reviewed files mention it', () => {
    const mentioning = srcDirs()
      .flatMap(sourceFiles)
      .filter((path) => MENTION.test(readFileSync(path, 'utf8')))
      .map((path) => relative(ROOT, path).split(sep).join('/'))
      .sort();
    expect(mentioning).toEqual(Object.keys(ALLOWED).sort());
  });
});

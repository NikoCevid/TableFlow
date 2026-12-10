import { describe, expect, it } from 'vitest';
import { localized, snapshotName } from './text.ts';

describe("menu texts in the reader's language (A-216)", () => {
  it('the translation, and Croatian where it is missing or blank', () => {
    expect(localized({ hr: 'Čaj', en: 'Tea' }, 'en')).toBe('Tea');
    expect(localized({ hr: 'Čaj', en: 'Tea' }, 'hr')).toBe('Čaj');
    expect(localized({ hr: 'Gemišt' }, 'en')).toBe('Gemišt');
    expect(localized({ hr: 'Gemišt', en: '  ' }, 'en')).toBe('Gemišt');
  });

  it('a name on an order: as it was ordered, Croatian on an older order', () => {
    expect(snapshotName('Čaj', { hr: 'Čaj', en: 'Tea' }, 'en')).toBe('Tea');
    expect(snapshotName('Čaj', null, 'en')).toBe('Čaj');
  });
});

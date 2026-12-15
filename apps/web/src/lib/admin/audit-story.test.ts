import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IMPORTANT_AUDIT_ACTIONS } from '@tableflow/shared';
import type { Locale } from '../../i18n/locales.ts';
import { createTranslator } from 'next-intl';
import { describe, expect, it } from 'vitest';
import en from '../../../messages/en.json' with { type: 'json' };
import hr from '../../../messages/hr.json' with { type: 'json' };
import { displayDay, displayMoney } from '../format.ts';
import { type StoryEntry, type StoryTools, auditStory } from './audit-story.ts';

/**
 * A-223, 5: the owner's log reads in sentences. Every kind of entry the API
 * writes has its own sentence in both languages, and nothing an entry holds
 * (ids, JSON, a staff member's free text) ever reaches the page.
 */
const API = fileURLToPath(new URL('../../../../api/src/', import.meta.url));

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return files(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

/** Every action the API records: literal, chosen by a condition, or passed to a helper. */
function recordedActions(): string[] {
  const found = new Set<string>();
  const patterns = [
    /action: '([a-z_]+\.[a-z_]+)'/g,
    /action: [^,\n]*\? '([a-z_]+\.[a-z_]+)' : '([a-z_]+\.[a-z_]+)'/g,
    /this\.record\(\s*tx,\s*actor,\s*meta,\s*'([a-z_]+\.[a-z_]+)'/g,
    /Action: '([a-z_]+\.[a-z_]+)' \| '([a-z_]+\.[a-z_]+)'/g,
    /action: '([a-z_]+\.[a-z_]+)' \| '([a-z_]+\.[a-z_]+)'/g,
  ];
  for (const path of files(API)) {
    const text = readFileSync(path, 'utf8');
    for (const pattern of patterns) {
      for (const match of text.matchAll(pattern)) {
        for (const action of match.slice(1).filter(Boolean)) found.add(action);
      }
    }
  }
  return [...found].sort();
}

/** Actions that never reach a venue's log: they are written without a venue. */
const NO_VENUE = /^(auth|catalog)\./;

/** Intl writes a no-break space before "€": compared as a plain space. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value).replace(/\s/g, ' ')) as T;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const ID = '0192f000-0000-7000-8000-00000000abcd';
const NOTE = 'BEZ ORAŠASTIH, alergija';

function tools(locale: Locale): StoryTools {
  const t = createTranslator({
    locale,
    messages: locale === 'hr' ? hr : en,
    namespace: 'admin.audit.story',
    onError: (error) => {
      throw error;
    },
  });
  return {
    t: (key, values) => (t as (k: string, v?: object) => string)(key, values),
    has: (key) => t.has(key as never),
    money: (amount) => displayMoney(amount, 'EUR', locale),
    day: (value) => displayDay(value, locale),
    locale,
    label: (action) => action,
  };
}

/**
 * The worst an entry can hold: ids everywhere, nested objects, a list of ids,
 * the staff's free text, plus the snapshot of what it is about.
 */
function heavy(action: string): StoryEntry {
  const junk = {
    id: ID,
    table_id: ID,
    order_id: ID,
    caused_by: ID,
    categoryId: ID,
    imageId: ID,
    modifierGroupIds: [ID, ID],
    delivered: [ID],
    nested: { deep: { id: ID } },
    list: [{ id: ID }],
    reason: NOTE,
    token_prefix: 'abcd1234',
  };
  return {
    action,
    before: { ...junk, status: 'PENDING', priceGross: 150, available: true, roles: ['WAITER'] },
    after: {
      ...junk,
      status: 'CANCELLED',
      priceGross: 170,
      available: false,
      roles: ['OWNER', 'WAITER'],
      reason_code: 'NOBODY_AT_TABLE',
      notes: 2,
      subject: {
        name: { hr: 'Espresso', en: 'Espresso' },
        table: { number: '3', name: null },
        order: 12,
      },
    },
    target: { name: 'Ana' },
  };
}

describe('audit entries in words (A-223, 5)', () => {
  const actions = recordedActions();

  it('finds what the API records', () => {
    expect(actions.length).toBeGreaterThan(50);
    expect(actions).toEqual(
      expect.arrayContaining([
        'product.price_changed',
        'order.cancelled',
        'table.finished',
        'member.disabled',
        'venue.legal_updated',
        'floor_plan.published',
        'floor_plan.table_placed',
      ]),
    );
  });

  for (const locale of ['hr', 'en'] as const) {
    it(`${locale}: every kind has its own sentence, never JSON, an id or free text`, () => {
      const unknown = tools(locale).t('unknown', { action: '' }).trim();
      for (const action of actions) {
        const story = auditStory(heavy(action), tools(locale));
        const text = [
          story.sentence,
          ...story.changes.flatMap((c) => [c.label, c.before, c.after]),
        ].join(' | ');
        expect(story.sentence.trim(), action).not.toBe('');
        expect(text, action).not.toMatch(UUID);
        expect(text, action).not.toMatch(/[{}[\]"]/);
        expect(text, action).not.toContain(NOTE);
        expect(text, action).not.toContain('abcd1234');
        if (!NO_VENUE.test(action)) expect(story.sentence, action).not.toContain(unknown);
      }
    });
  }

  it('reads as the product owner asked', () => {
    const hrTools = tools('hr');
    const story = (entry: StoryEntry) => plain(auditStory(entry, hrTools));
    expect(
      story({
        action: 'product.price_changed',
        before: { priceGross: 150 },
        after: { priceGross: 170, subject: { name: { hr: 'Espresso' } } },
      }),
    ).toEqual({
      sentence: 'Cijena proizvoda „Espresso” promijenjena je s 1,50 € na 1,70 €',
      important: true,
      changes: [{ label: 'Cijena', before: '1,50 €', after: '1,70 €' }],
    });
    expect(
      story({
        action: 'order.cancelled',
        before: { status: 'PENDING' },
        after: {
          status: 'CANCELLED',
          reason: 'Nema nikoga za stolom',
          reason_code: 'NOBODY_AT_TABLE',
          subject: { order: 4, table: { number: '2', name: null } },
        },
      }).sentence,
    ).toBe('Odbijena narudžba #4 za Stol 2: Nema nikoga za stolom');
    expect(
      story({
        action: 'table.finished',
        after: {
          delivered: [ID],
          still_waiting: 0,
          still_accepted: 0,
          sessions_ended: 1,
          subject: { table: { number: '3', name: null } },
        },
        before: null,
      }),
    ).toMatchObject({ sentence: 'Stol 3 dovršen (1 narudžba)', important: false });
    const paused = story({
      action: 'venue.ordering_changed',
      before: { orderingEnabled: true },
      after: { orderingEnabled: false },
    });
    expect(paused.sentence).toBe('Naručivanje u kafiću pauzirano');
    expect(paused.changes).toEqual([
      { label: 'Naručivanje', before: 'uključeno', after: 'pauzirano' },
    ]);
  });

  it('a base price and the reference date, with their days (A-225)', () => {
    const subject = { name: { hr: 'Espresso', en: 'Espresso' } };
    const entry = (before: object, after: object): StoryEntry => ({
      action: 'product.base_price_changed',
      before,
      after: { ...after, subject },
    });
    const none = { basePriceGross: null, basePriceDate: null };
    const old = { basePriceGross: 270, basePriceDate: '2026-09-10' };
    const now = { basePriceGross: 280, basePriceDate: '2026-09-10' };
    const told = (value: StoryEntry, locale: Locale) => plain(auditStory(value, tools(locale)));

    expect(told(entry(old, now), 'hr')).toEqual({
      sentence:
        'Bazna cijena proizvoda „Espresso” promijenjena je s 2,70 € na 2,80 € (na 10. 9. 2026.)',
      important: true,
      changes: [{ label: 'Bazna cijena', before: '2,70 €', after: '2,80 €' }],
    });
    expect(told(entry(old, now), 'en').sentence).toBe(
      'Base price of “Espresso” changed from €2.70 to €2.80 (on 10 Sep 2026)',
    );
    expect(told(entry(none, now), 'hr').sentence).toBe(
      'Bazna cijena proizvoda „Espresso” postavljena je na 2,80 € (na 10. 9. 2026.)',
    );
    expect(told(entry(now, none), 'hr').sentence).toBe(
      'Bazna cijena proizvoda „Espresso” je uklonjena',
    );
    expect(told(entry(now, { ...now, basePriceDate: '2026-11-20' }), 'hr')).toMatchObject({
      sentence:
        'Datum bazne cijene proizvoda „Espresso” promijenjen je s 10. 9. 2026. na 20. 11. 2026.',
      changes: [{ label: 'Datum bazne cijene', before: '10. 9. 2026.', after: '20. 11. 2026.' }],
    });
    const date: StoryEntry = {
      action: 'venue.base_price_date_changed',
      before: { basePriceReferenceDate: '2026-09-10' },
      after: { basePriceReferenceDate: '2025-05-02' },
    };
    expect(told(date, 'hr')).toMatchObject({
      sentence: 'Referentni datum bazne cijene promijenjen je s 10. 9. 2026. na 2. 5. 2025.',
      important: true,
    });
    expect(told(date, 'en').sentence).toBe(
      'Reference date of base prices changed from 10 Sep 2026 to 2 May 2025',
    );
  });

  it('a renamed or deleted thing keeps the name it had: from the entry, not from now', () => {
    const entry: StoryEntry = {
      action: 'product.availability_changed',
      before: { available: true },
      after: { available: false, subject: { name: { hr: 'Stari naziv', en: 'Old name' } } },
    };
    expect(auditStory(entry, tools('hr')).sentence).toBe('Proizvod „Stari naziv” je rasprodan');
    expect(auditStory(entry, tools('en')).sentence).toBe('“Old name” is sold out');
  });

  it('an entry older than its snapshot still reads, without a name', () => {
    expect(
      plain(
        auditStory(
          {
            action: 'product.price_changed',
            before: { priceGross: 100 },
            after: { priceGross: 120 },
          },
          tools('hr'),
        ).sentence,
      ),
    ).toBe('Cijena proizvoda promijenjena je s 1,00 € na 1,20 €');
    expect(
      auditStory(
        { action: 'table.ordering_changed', before: {}, after: { orderingEnabled: false } },
        tools('hr'),
      ).sentence,
    ).toBe('Naručivanje za stol pauzirano');
  });

  it("a guest's removed notes: how many, never what they said", () => {
    const story = auditStory(
      {
        action: 'order.notes_redacted',
        before: null,
        after: {
          reason: 'GUEST_REQUEST',
          notes: 2,
          subject: { order: 7, table: { number: '5', name: null } },
        },
      },
      tools('hr'),
    );
    expect(story.sentence).toBe('Obrisane napomene gosta na narudžbi #7 za Stol 5 (2 napomene)');
    expect(story.important).toBe(true);
  });

  it('a kind the page does not know reads by its name, never by its contents', () => {
    const story = auditStory(
      { action: 'something.new', before: { a: ID }, after: { b: { c: 1 } } },
      tools('hr'),
    );
    expect(story.sentence).toBe('Izmjena: something.new');
    expect(JSON.stringify(story.changes)).not.toMatch(UUID);
  });

  it('"Važno" is what the brief lists', () => {
    expect([...IMPORTANT_AUDIT_ACTIONS].sort()).toEqual(
      [
        'product.price_changed',
        'modifier.price_changed',
        'product.base_price_changed',
        'venue.base_price_date_changed',
        'order.cancelled',
        'venue.ordering_changed',
        'table.ordering_changed',
        'product.availability_changed',
        'member.role_changed',
        'member.removed',
        'member.disabled',
        'member.enabled',
        'member.login_link_issued',
        'invitation.created',
        'invitation.accepted',
        'invitation.revoked',
        'invitation.reissued',
        'order.notes_redacted',
      ].sort(),
    );
    for (const action of ['order.created', 'table.finished', 'qr.rotated', 'media.uploaded']) {
      expect(auditStory({ action, before: null, after: null }, tools('hr')).important).toBe(false);
    }
  });
});

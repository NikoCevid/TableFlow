import { readFileSync } from 'node:fs';
import { loadLegalEnv } from '@tableflow/config';
import { describe, expect, it } from 'vitest';
import { LOCALE_COOKIE_MAX_AGE } from '../../i18n/choose-locale.ts';
import { THEME_COOKIE_MAX_AGE } from '../theme.ts';
import { type LegalDocument, type LegalText, UNDETERMINED } from './document.ts';
import { privacy } from './privacy.ts';
import { terms } from './terms.ts';

const PAGES: [string, LegalText][] = [
  ['privacy', privacy],
  ['terms', terms],
];
const facts = loadLegalEnv({});
/** The shape of a page: its sections and what each holds, without the words. */
const shape = (document: LegalDocument) =>
  document.sections.map(({ id, blocks }) => ({
    id,
    blocks: blocks.map((block) => {
      if (block.kind === 'list') return `list ${String(block.items.length)}`;
      if (block.kind === 'table') return `table ${block.rows.map((row) => row.length).join()}`;
      return block.kind;
    }),
  }));

describe.each(PAGES)('%s (A-218)', (_name, text) => {
  const page = text(facts);

  it('both languages say the same: section by section, row by row', () => {
    expect(shape(page.en)).toEqual(shape(page.hr));
  });

  it('every table row fills its columns', () => {
    for (const { sections } of [page.hr, page.en]) {
      for (const block of sections.flatMap(({ blocks }) => blocks)) {
        if (block.kind !== 'table') continue;
        for (const row of block.rows) expect(row).toHaveLength(block.head.length);
      }
    }
  });

  it('no Croatian in the English text', () => {
    expect(JSON.stringify(page.en)).not.toMatch(/[čćžšđ]/i);
  });

  it('claims no compliance: that is for a lawyer to say', () => {
    expect(JSON.stringify(page)).not.toMatch(/usklađen|u skladu s GDPR|compliant|complies|GDPR/i);
  });
});

/** The words of a page, without the ids of its sections. */
const wordsOf = (document: LegalDocument): string =>
  JSON.stringify(document.sections.map(({ title, blocks }) => [title, blocks]));

describe('periods (A-219)', () => {
  const settings = loadLegalEnv({
    ORDER_NOTE_RETENTION_DAYS: '14',
    GUEST_SESSION_RETENTION_DAYS: '61',
  });

  it.each(PAGES)('%s: the only numbers are those of the settings', (name, text) => {
    for (const document of Object.values(text(settings))) {
      const numbers = [...new Set(wordsOf(document).match(/\d+/g) ?? [])].sort();
      expect(numbers).toEqual(name === 'privacy' ? ['14', '61'] : []);
    }
  });

  it('orders, staff records and backups: the period is still being determined', () => {
    const { hr, en } = privacy(settings);
    for (const [document, sentence, order] of [
      [hr, UNDETERMINED.hr, 'Narudžba:'],
      [en, UNDETERMINED.en, 'The order:'],
    ] as const) {
      const rows = document.sections
        .flatMap(({ blocks }) => blocks)
        .flatMap((block) => (block.kind === 'table' ? block.rows : []));
      const orders = rows.find(([what]) => what?.startsWith(order));
      expect(orders?.[2]).toContain(sentence);
      expect(orders?.[2]).not.toMatch(/\d/);
      for (const id of ['osoblje', 'kopije']) {
        const section = JSON.stringify(document.sections.find((one) => one.id === id)?.blocks);
        expect(section, id).toContain(sentence);
        expect(section, id).not.toMatch(/\d/);
      }
    }
  });

  it('the cookies of the language and the theme last the year the page says', () => {
    expect(LOCALE_COOKIE_MAX_AGE).toBe(365 * 24 * 60 * 60);
    expect(THEME_COOKIE_MAX_AGE).toBe(365 * 24 * 60 * 60);
  });

  it.each(['ugovor-s-kaficem.md', 'ugovor-o-obradi.md'])(
    '%s: no period but the default of a named setting',
    (file) => {
      const text = readFileSync(
        new URL(`../../../../../docs/legal/${file}`, import.meta.url),
        'utf8',
      );
      const invented = text
        .replace(/\(postavka `[A-Z_]+`, zadano \d+ dana\)/g, '')
        .match(/\d+\s*(dan|sat|mjesec|godin)\S*|jednog sata/g);
      expect(invented).toBeNull();
    },
  );
});

describe('privacy (A-218)', () => {
  it('names the periods of this installation', () => {
    const text = JSON.stringify(
      privacy(
        loadLegalEnv({ ORDER_NOTE_RETENTION_DAYS: '14', GUEST_SESSION_RETENTION_DAYS: '61' }),
      ),
    );
    expect(text).toContain('nakon 14 dana');
    expect(text).toContain('after 14 days');
    expect(text).toContain('u roku od 61 dana');
    expect(text).toContain('within 61 days');
    expect(text).not.toContain('30 dana od narudžbe');
  });

  it('names the cookies and every sub-processor, in both languages', () => {
    for (const document of Object.values(privacy(facts))) {
      const text = JSON.stringify(document);
      for (const name of [
        '__Host-tf_guest',
        'tf_lang',
        'tf_theme',
        'Supabase',
        'Hetzner',
        'Brevo',
        'Sentry',
      ]) {
        expect(text, name).toContain(name);
      }
      expect(text).toContain('Backblaze');
    }
  });
});

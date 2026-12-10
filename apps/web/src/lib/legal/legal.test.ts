import { describe, expect, it } from 'vitest';
import { type LegalDocument, type LegalText } from './document.ts';
import { legalFacts } from './facts.ts';
import { privacy } from './privacy.ts';
import { terms } from './terms.ts';

const PAGES: [string, LegalText][] = [
  ['privacy', privacy],
  ['terms', terms],
];
const facts = legalFacts({});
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

describe('legalFacts (A-218)', () => {
  it('what is not set is null, never made up; empty counts as not set', () => {
    expect(facts.operator).toEqual({ name: null, oib: null, address: null, email: null });
    expect(legalFacts({ LEGAL_OPERATOR_NAME: '  ', LEGAL_PRIVACY_EMAIL: '' })).toEqual(facts);
  });

  it('reads the operator and the periods of the worker', () => {
    expect(
      legalFacts({
        LEGAL_OPERATOR_NAME: ' Primjer d.o.o. ',
        LEGAL_OPERATOR_OIB: '00000000001',
        LEGAL_OPERATOR_ADDRESS: 'Ulica 1, Zagreb',
        LEGAL_PRIVACY_EMAIL: 'privatnost@primjer.test',
        ORDER_NOTE_RETENTION_DAYS: '14',
        GUEST_SESSION_RETENTION_DAYS: '60',
      }),
    ).toEqual({
      operator: {
        name: 'Primjer d.o.o.',
        oib: '00000000001',
        address: 'Ulica 1, Zagreb',
        email: 'privatnost@primjer.test',
      },
      noteRetentionDays: 14,
      sessionRetentionDays: 60,
    });
  });

  it('a period the worker would refuse is refused here too: the page promises nothing false', () => {
    for (const value of ['0', '366', '1.5', 'trideset']) {
      expect(() => legalFacts({ ORDER_NOTE_RETENTION_DAYS: value })).toThrow(
        'ORDER_NOTE_RETENTION_DAYS',
      );
    }
    expect(() => legalFacts({ GUEST_SESSION_RETENTION_DAYS: '3651' })).toThrow(
      'GUEST_SESSION_RETENTION_DAYS',
    );
  });
});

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

describe('privacy (A-218)', () => {
  it('names the periods of this installation', () => {
    const text = JSON.stringify(
      privacy(legalFacts({ ORDER_NOTE_RETENTION_DAYS: '14', GUEST_SESSION_RETENTION_DAYS: '61' })),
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
      for (const name of ['__Host-tf_guest', 'tf_lang', 'Supabase', 'Hetzner', 'Brevo', 'Sentry']) {
        expect(text, name).toContain(name);
      }
      expect(text).toContain('Backblaze');
    }
  });
});

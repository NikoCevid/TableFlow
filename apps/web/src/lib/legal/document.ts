import type { Locale } from '../../i18n/locales.ts';
import type { LegalFacts } from './facts.ts';

/**
 * A legal page as data (A-218). The texts live outside messages/*.json on
 * purpose: those go to every browser with every page, these are rendered on
 * the server and only where they are read.
 */
export type LegalBlock =
  | { readonly kind: 'p'; readonly text: string }
  | { readonly kind: 'list'; readonly items: readonly string[] }
  | {
      readonly kind: 'table';
      readonly head: readonly string[];
      readonly rows: readonly (readonly string[])[];
    }
  /** The venue's own data, when the guest came from its menu. */
  | { readonly kind: 'venue' }
  /** The operator of the platform, from the configuration. */
  | { readonly kind: 'operator' };

export interface LegalSection {
  readonly id: string;
  readonly title: string;
  readonly blocks: readonly LegalBlock[];
}

export interface LegalDocument {
  readonly title: string;
  readonly intro: string;
  readonly sections: readonly LegalSection[];
}

/** The day these drafts were written (ISO); change it with the text. */
export const LEGAL_DRAFT_DATE = '2026-12-10';

/** Backups older than this are gone (A-217: the rule of the backup bucket). */
export const BACKUP_DAYS = 60;

export type LegalText = (facts: LegalFacts) => Readonly<Record<Locale, LegalDocument>>;

export const p = (text: string): LegalBlock => ({ kind: 'p', text });
export const list = (...items: readonly string[]): LegalBlock => ({ kind: 'list', items });

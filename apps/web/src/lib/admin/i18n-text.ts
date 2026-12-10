import type { CategoryView } from '../api.ts';

/** A text the venue writes in several languages; Croatian is required. */
export type I18nText = CategoryView['name'];

/**
 * The text with its Croatian (and optionally English) version replaced.
 * Other languages already stored are kept: a form that shows only some
 * languages must not erase the rest. `en === undefined` leaves English as it
 * was; `null` removes it.
 */
export function withLocales(base: I18nText | null, hr: string, en?: string | null): I18nText {
  const next: Record<string, string> = { ...(base ?? {}), hr: hr.trim() };
  if (en === null) delete next.en;
  else if (en !== undefined) next.en = en;
  return next as I18nText;
}

/** Whether an English guest reads an English text here, and not the Croatian one (A-216). */
export const hasEnglish = (text: I18nText): boolean => (text.en ?? '').trim() !== '';

import type { Locale } from '../i18n/locales.ts';
import { localeCookie, type Surface } from '../i18n/choose-locale.ts';
import { type Me, api, call } from './api.ts';

/**
 * The language of a member of staff belongs to their account (A-216): the
 * cookie only tells the next page what it is before anyone asks the API. On a
 * shared tablet every person therefore finds their own language.
 */

/** Chosen on a page without a session (sign-in, invitation): kept for who signs in there next. */
let chosenSignedOut: Locale | null = null;
/** Grows with every saved choice, so that an account read before it is not taken for news. */
let saves = 0;

export function rememberLocale(surface: Surface, locale: Locale): void {
  document.cookie = localeCookie(surface, locale, window.location.protocol === 'https:');
}

const save = (locale: Locale) => call(api().PUT('/api/v1/auth/locale', { body: { locale } }));

/** A choice in the menu: the account first, so the page never shows what was not saved. */
export async function chooseStaffLocale(locale: Locale, signedIn: boolean): Promise<void> {
  if (signedIn) {
    await save(locale);
    saves += 1;
    chosenSignedOut = null;
  } else {
    chosenSignedOut = locale;
  }
  rememberLocale('staff', locale);
}

/** Call before reading the account; answers what to do with what was read. */
export function localeSync(): (me: Me) => Promise<Locale | null> {
  const before = saves;
  return async (me) => {
    if (saves !== before) return null;
    let locale = me.user.locale;
    if (chosenSignedOut !== null) {
      const chosen = chosenSignedOut;
      chosenSignedOut = null;
      if (chosen !== locale) {
        try {
          await save(chosen);
          saves += 1;
          locale = chosen;
        } catch {
          // The account keeps what it had, and so does the page.
        }
      }
    }
    rememberLocale('staff', locale);
    return locale;
  };
}

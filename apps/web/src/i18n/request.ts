import { headers } from 'next/headers';
import { getRequestConfig } from 'next-intl/server';
import { LOCALE_HEADER } from './choose-locale.ts';
import { DEFAULT_TIME_ZONE, toLocale } from './locales.ts';

/** The language src/proxy.ts chose for this request (A-216). */
export default getRequestConfig(async () => {
  const locale = toLocale((await headers()).get(LOCALE_HEADER));
  const messages = (await import(`../../messages/${locale}.json`)) as {
    default: Record<string, unknown>;
  };
  return { locale, messages: messages.default, timeZone: DEFAULT_TIME_ZONE };
});

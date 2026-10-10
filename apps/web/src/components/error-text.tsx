'use client';

import { useTranslations } from 'next-intl';
import { errorKey, retryAfterSeconds } from '../lib/errors.ts';

/** The translated message for any failure, with the wait time when there is one. */
export function useErrorText(): (error: unknown) => string {
  const t = useTranslations();
  return (error) => {
    const message = t(errorKey(error));
    const seconds = retryAfterSeconds(error);
    return seconds === null ? message : `${message} ${t('login.retryIn', { seconds })}`;
  };
}

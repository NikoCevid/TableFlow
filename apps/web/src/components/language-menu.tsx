'use client';

import { Alert } from '@tableflow/ui';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { useState, useTransition } from 'react';
import { LOCALES, LOCALE_NAMES, type Locale, toLocale } from '../i18n/locales.ts';
import { chooseStaffLocale, rememberLocale } from '../lib/staff-locale.ts';
import { HeaderMenu } from './header-menu.tsx';

/** Whose choice it is: a guest's (this browser), an account's, or a staff page without a session. */
export type LanguageOwner = 'guest' | 'account' | 'signed-out';

/**
 * The language menu of every header (A-216): a small flag and "HR" or "EN".
 * The flags are our own files (Windows shows no flag emoji). The page is
 * rendered again in the other language where it stands: the address, the
 * basket and what is typed in a form stay.
 */
export function LanguageMenu({ owner }: { readonly owner: LanguageOwner }) {
  const t = useTranslations('language');
  const router = useRouter();
  const current = toLocale(useLocale());
  const [saving, setSaving] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [failed, setFailed] = useState(false);

  const choose = async (locale: Locale) => {
    setFailed(false);
    if (locale === current) return;
    setSaving(true);
    try {
      if (owner === 'guest') rememberLocale('guest', locale);
      else await chooseStaffLocale(locale, owner === 'account');
      startRefresh(() => {
        router.refresh();
      });
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <HeaderMenu
      title={t('title')}
      buttonLabel={t('button')}
      mark={
        <>
          <Flag locale={current} />
          <span aria-hidden="true" className="language__code">
            {current.toUpperCase()}
          </span>
        </>
      }
      busy={saving || refreshing}
      options={LOCALES.map((locale) => ({
        key: locale,
        label: LOCALE_NAMES[locale],
        lang: locale,
        mark: <Flag locale={locale} />,
        current: locale === current,
      }))}
      onChoose={(locale) => void choose(locale)}
    >
      {failed ? (
        <Alert tone="danger" live="alert" className="language__error">
          {t('notChanged')}
        </Alert>
      ) : null}
    </HeaderMenu>
  );
}

function Flag({ locale }: { readonly locale: Locale }) {
  return <img className="language__flag" src={`/flags/${locale}.svg`} alt="" />;
}

'use client';

import { Alert, Icon } from '@tableflow/ui';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useId, useRef, useState, useTransition } from 'react';
import { LOCALES, LOCALE_NAMES, type Locale, toLocale } from '../i18n/locales.ts';
import { chooseStaffLocale, rememberLocale } from '../lib/staff-locale.ts';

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
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [failed, setFailed] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const listId = useId();

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && root.current?.contains(event.target) !== true) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
    };
  }, [open]);

  const choose = async (locale: Locale) => {
    setOpen(false);
    button.current?.focus();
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
    <div
      ref={root}
      className="language"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return;
        event.stopPropagation();
        setOpen(false);
        button.current?.focus();
      }}
      onBlur={(event) => {
        // Tab past the last language closes the list; a tap outside is caught above.
        if (event.relatedTarget !== null && !event.currentTarget.contains(event.relatedTarget)) {
          setOpen(false);
        }
      }}
    >
      <button
        ref={button}
        type="button"
        className="language__button"
        aria-label={t('button')}
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-busy={saving || refreshing}
        onClick={() => {
          setOpen((shown) => !shown);
        }}
      >
        <Flag locale={current} />
        <span aria-hidden="true">{current.toUpperCase()}</span>
      </button>
      {open ? (
        <ul id={listId} className="language__list" aria-label={t('title')}>
          {LOCALES.map((locale) => (
            <li key={locale}>
              <button
                type="button"
                lang={locale}
                aria-current={locale === current ? 'true' : undefined}
                onClick={() => void choose(locale)}
              >
                <Flag locale={locale} />
                <span>{LOCALE_NAMES[locale]}</span>
                {locale === current ? <Icon name="check" size={18} /> : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {failed ? (
        <Alert tone="danger" live="alert" className="language__error">
          {t('notChanged')}
        </Alert>
      ) : null}
    </div>
  );
}

function Flag({ locale }: { readonly locale: Locale }) {
  return <img className="language__flag" src={`/flags/${locale}.svg`} alt="" />;
}

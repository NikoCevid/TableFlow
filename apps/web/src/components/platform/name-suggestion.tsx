'use client';

import { Button } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import type { CatalogItem } from '../../lib/api.ts';
import { suggestEnglishName } from '../../lib/platform/english-names.ts';

/**
 * The English name of something in the catalogue (A-218): the one it has, or
 * "Prijedlog: ..." with one button that saves it and one that opens the form
 * with it filled in. Until one of them is pressed nothing is saved.
 */
export function EnglishName({
  name,
  busy,
  onConfirm,
  onCorrect,
}: {
  readonly name: CatalogItem['name'];
  readonly busy: boolean;
  readonly onConfirm: (english: string) => void;
  readonly onCorrect: (english: string) => void;
}) {
  const t = useTranslations('platform.catalog');
  if (name.en !== undefined) {
    return (
      <span className="menu-english muted" lang="en" data-testid="english-name">
        {name.en}
      </span>
    );
  }
  const suggestion = suggestEnglishName(name.hr);
  if (suggestion === null) return null;
  return (
    <span className="name-suggestion" data-testid="name-suggestion" data-sure={suggestion.sure}>
      <span className="name-suggestion__text">
        {t.rich('suggestion', {
          name: suggestion.text,
          strong: (chunks) => <strong lang="en">{chunks}</strong>,
        })}
        {suggestion.sure ? null : (
          <span className="name-suggestion__check">{t('suggestionCheck')}</span>
        )}
      </span>
      <Button
        variant="secondary"
        busy={busy}
        aria-label={t('suggestionConfirmNamed', { name: suggestion.text })}
        onClick={() => {
          onConfirm(suggestion.text);
        }}
      >
        {t('suggestionConfirm')}
      </Button>
      <Button
        variant="ghost"
        disabled={busy}
        aria-label={t('suggestionCorrectNamed', { name: suggestion.text })}
        onClick={() => {
          onCorrect(suggestion.text);
        }}
      >
        {t('suggestionCorrect')}
      </Button>
    </span>
  );
}

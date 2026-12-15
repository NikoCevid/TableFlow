'use client';

import { useLocale, useTranslations } from 'next-intl';
import { useMemo } from 'react';
import { toLocale } from '../../i18n/locales.ts';
import { type Story, type StoryEntry, auditStory } from '../../lib/admin/audit-story.ts';
import { useFormat } from '../../lib/use-format.ts';
import { useAuditText } from './use-audit-text.ts';

/**
 * The owner's log in words (A-223, 5): lib/admin/audit-story.ts with this
 * page's language, its translations and the venue's currency.
 */
export function useAuditStory(currency: string): (entry: StoryEntry) => Story {
  const t = useTranslations('admin.audit.story');
  const locale = toLocale(useLocale());
  const { displayDay, displayMoney } = useFormat();
  const { label } = useAuditText();
  return useMemo(() => {
    const tools = {
      t: (key: string, values?: Record<string, string | number>) => t(key, values),
      has: (key: string) => t.has(key),
      money: (amount: number) => displayMoney(amount, currency),
      day: displayDay,
      locale,
      label,
    };
    return (entry: StoryEntry) => auditStory(entry, tools);
  }, [t, locale, displayDay, displayMoney, currency, label]);
}

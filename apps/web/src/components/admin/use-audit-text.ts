'use client';

import { useTranslations } from 'next-intl';
import { actionParts } from '../../lib/admin/analytics.ts';

/**
 * How the audit log is read out: "Stolovi: dodano", and who did it, the
 * platform by name ("Platforma (Ana)", A-188).
 */
export function useAuditText(): {
  readonly label: (action: string) => string;
  readonly who: (entry: {
    readonly actorType: 'STAFF' | 'GUEST' | 'SYSTEM' | 'PLATFORM' | 'DEVICE';
    readonly actor: { readonly name: string } | null;
  }) => string;
} {
  const tl = useTranslations('admin.audit');
  const label = (action: string) => {
    const { family, verb } = actionParts(action);
    const familyKey = `families.${family}`;
    const verbKey = `verbs.${verb}`;
    if (!tl.has(familyKey)) return action;
    return verb !== '' && tl.has(verbKey)
      ? `${tl(familyKey)}: ${tl(verbKey)}`
      : `${tl(familyKey)}: ${verb}`;
  };
  const who: ReturnType<typeof useAuditText>['who'] = (entry) => {
    if (entry.actorType === 'PLATFORM') {
      return entry.actor === null
        ? tl('actor.PLATFORM')
        : tl('platformActor', { name: entry.actor.name });
    }
    return (
      entry.actor?.name ??
      (entry.actorType === 'STAFF' ? tl('formerMember') : tl(`actor.${entry.actorType}`))
    );
  };
  return { label, who };
}

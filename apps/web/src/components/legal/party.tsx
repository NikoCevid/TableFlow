import { useTranslations } from 'next-intl';

export interface PartyField {
  readonly label: string;
  /** Null: not known. The page says so instead of guessing. */
  readonly value: string | null;
  readonly email?: boolean;
}

/** Who someone is, field by field; a field without a value is marked, never left out. */
export function Party({
  fields,
  testId,
}: {
  readonly fields: readonly PartyField[];
  readonly testId: string;
}) {
  const t = useTranslations('legal');
  return (
    <dl className="legal-party" data-testid={testId}>
      {fields.map(({ label, value, email = false }) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>
            {value === null ? (
              <mark className="legal-missing">{t('missing')}</mark>
            ) : email ? (
              <a href={`mailto:${value}`}>{value}</a>
            ) : (
              value
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

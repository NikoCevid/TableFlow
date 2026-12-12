'use client';

import type { LegalEnv } from '@tableflow/config';
import { Alert } from '@tableflow/ui';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import type { LegalBlock, LegalDocument } from '../../lib/legal/document.ts';
import { LEGAL_ROUTES } from '../../lib/navigation.ts';
import { LanguageMenu } from '../language-menu.tsx';
import { LegalHomeLink } from './legal-home.tsx';
import { ThemeMenu } from '../theme-menu.tsx';
import { Party } from './party.tsx';
import { VenueParty } from './venue-party.tsx';

/** A legal page as it reads (A-218): its notice, its sections, who is who. */
export function LegalView({
  content,
  operator,
  date,
  current,
}: {
  readonly content: LegalDocument;
  readonly operator: LegalEnv['operator'];
  /** When the draft was written, in the page's language. */
  readonly date: string;
  readonly current: keyof typeof LEGAL_ROUTES;
}) {
  const t = useTranslations('legal');
  return (
    <>
      <header className="legal-top">
        <LegalHomeLink />
        <nav aria-label={t('navLabel')}>
          {(['privacy', 'terms'] as const).map((page) => (
            <Link
              key={page}
              href={LEGAL_ROUTES[page]}
              aria-current={page === current ? 'page' : undefined}
            >
              {t(page)}
            </Link>
          ))}
        </nav>
        <ThemeMenu />
        <LanguageMenu owner="guest" />
      </header>
      <main id="content" className="legal" data-testid="legal-page">
        <h1 className="tf-display">{content.title}</h1>
        <Alert tone="warning">
          <span data-testid="legal-draft">
            <strong>{t('draftTitle')}</strong> {t('draft', { date })}
          </span>
        </Alert>
        <p>{content.intro}</p>
        {content.sections.map((section) => (
          <section key={section.id} id={section.id} aria-labelledby={`t-${section.id}`}>
            <h2 id={`t-${section.id}`}>{section.title}</h2>
            {section.blocks.map((block, index) => (
              <Block key={index} block={block} operator={operator} />
            ))}
          </section>
        ))}
      </main>
    </>
  );
}

function Block({
  block,
  operator,
}: {
  readonly block: LegalBlock;
  readonly operator: LegalEnv['operator'];
}) {
  const t = useTranslations('legal');
  switch (block.kind) {
    case 'p':
      return <p>{block.text}</p>;
    case 'list':
      return (
        <ul>
          {block.items.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      );
    case 'table':
      // On a phone each row is a block of its own, with the heads beside the cells.
      return (
        <table className="legal-table">
          <thead>
            <tr>
              {block.head.map((head) => (
                <th key={head} scope="col">
                  {head}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.rows.map((row) => (
              <tr key={row[0]}>
                {row.map((cell, column) => (
                  <td key={block.head[column]} data-head={block.head[column]}>
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      );
    case 'venue':
      return <VenueParty />;
    case 'operator':
      return (
        <Party
          testId="legal-operator"
          fields={[
            { label: t('company'), value: operator.name },
            { label: t('oib'), value: operator.oib },
            { label: t('address'), value: operator.address },
            { label: t('privacyEmail'), value: operator.email, email: true },
          ]}
        />
      );
  }
}

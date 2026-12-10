import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { LEGAL_ROUTES } from '../../lib/navigation.ts';

/** "Privatnost · Uvjeti" (A-218): under the guest's menu, at the location question, on sign-in pages. */
export function LegalLinks() {
  const t = useTranslations('legal');
  return (
    <nav className="legal-links" aria-label={t('navLabel')}>
      <Link href={LEGAL_ROUTES.privacy} prefetch={false}>
        {t('privacy')}
      </Link>
      <span aria-hidden="true">·</span>
      <Link href={LEGAL_ROUTES.terms} prefetch={false}>
        {t('terms')}
      </Link>
    </nav>
  );
}

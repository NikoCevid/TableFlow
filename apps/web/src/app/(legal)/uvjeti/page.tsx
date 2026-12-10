import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { LegalPage } from '../../../components/legal/legal-page.tsx';
import { terms } from '../../../lib/legal/terms.ts';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations();
  return { title: `${t('legal.terms')} · ${t('app.name')}` };
}

/** /uvjeti (A-218): no sign-in, in the language of whoever reads it. */
export default function TermsPage() {
  return <LegalPage text={terms} current="terms" />;
}

import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { LegalPage } from '../../../components/legal/legal-page.tsx';
import { privacy } from '../../../lib/legal/privacy.ts';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations();
  return { title: `${t('legal.privacy')} · ${t('app.name')}` };
}

/** /privatnost (A-218): no sign-in, in the language of whoever reads it. */
export default function PrivacyPage() {
  return <LegalPage text={privacy} current="privacy" />;
}

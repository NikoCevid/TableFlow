import Link from 'next/link';
import { getTranslations } from 'next-intl/server';

/**
 * The app's 404: the same words as the API's NOT_FOUND, whatever was asked
 * for (a page that does not exist, or one that is not there for this user,
 * such as orders in the platform's workspace of a venue).
 */
export default async function NotFound() {
  const t = await getTranslations();
  return (
    <main id="content" className="app-not-found tf-stack">
      <h1>{t('errors.notFoundTitle')}</h1>
      <p>{t('errors.NOT_FOUND')}</p>
      <p>
        <Link href="/">{t('errors.home')}</Link>
      </p>
    </main>
  );
}

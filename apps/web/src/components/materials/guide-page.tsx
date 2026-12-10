'use client';

import { useTranslations } from 'next-intl';
import { GUIDES, GUIDE_SHOT, type Guide, type GuideName } from '../../lib/platform/guides.ts';
import { useAdmin } from '../admin/admin-context.tsx';
import { PrintHead } from './print-head.tsx';

/** "Upute za konobara" / "Upute za vlasnika" (A-218): one A4 page with the café's name. */
export function GuidePage({ name }: { readonly name: GuideName }) {
  const t = useTranslations('platform.materials');
  const { access } = useAdmin();
  const guide: Guide = GUIDES[name];
  return (
    <section>
      <PrintHead title={t(`${name}.title`)} />
      <div className="sheet-scroll" tabIndex={0} role="region" aria-label={t(`${name}.title`)}>
        <article className="sheet-a4 guide" lang="hr" data-testid="guide" data-guide={name}>
          <header className="guide__head">
            <h3>{guide.title}</h3>
            <p className="guide__venue">{access.venueName}</p>
            <p>{guide.intro}</p>
          </header>
          <ol className="guide__steps">
            {guide.steps.map((step, index) => (
              <li key={step.shot} data-testid="guide-step">
                <img
                  src={`/guides/${step.shot}.jpg`}
                  alt={step.alt}
                  width={GUIDE_SHOT.width}
                  height={GUIDE_SHOT.height}
                />
                <h4>
                  <span className="guide__number">{index + 1}</span> {step.title}
                </h4>
                <p>{step.text}</p>
              </li>
            ))}
          </ol>
          <footer className="guide__foot">
            <p>{guide.footer}</p>
            <p>
              Adresa za prijavu: <strong>{`${window.location.host}/login`}</strong>
            </p>
          </footer>
        </article>
      </div>
    </section>
  );
}

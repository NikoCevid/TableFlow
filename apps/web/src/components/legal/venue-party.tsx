'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { type GuestVenue, api, call } from '../../lib/api.ts';
import { GUEST_ROUTES } from '../guest/routes.ts';
import { Party } from './party.tsx';

/**
 * The controller: the café the guest is at, as its settings name it (A-218).
 * The page is open to anyone; without a guest session (or when the API does
 * not answer) it says where the café's data is found.
 */
export function VenueParty() {
  const t = useTranslations('legal');
  const [venue, setVenue] = useState<GuestVenue | null>(null);
  useEffect(() => {
    let left = false;
    call(api().GET('/api/v1/guest/venue')).then(
      (answer) => {
        if (!left) setVenue(answer);
      },
      () => undefined,
    );
    return () => {
      left = true;
    };
  }, []);

  if (venue === null) {
    return (
      <p className="legal-note" data-testid="legal-venue-unknown">
        {t('venueUnknown')}
      </p>
    );
  }
  const filled = (parts: readonly (string | null)[], separator: string) =>
    parts.filter((part) => part !== null && part !== '').join(separator);
  const address = filled([venue.address, filled([venue.postalCode, venue.city], ' ')], ', ');
  return (
    <>
      <Party
        testId="legal-venue"
        fields={[
          { label: t('venue'), value: venue.name },
          { label: t('company'), value: venue.legalName },
          { label: t('oib'), value: venue.oib },
          { label: t('address'), value: address === '' ? null : address },
          { label: t('email'), value: venue.contactEmail, email: true },
        ]}
      />
      <p>
        <Link href={GUEST_ROUTES.menu} data-testid="legal-back">
          {t('backToMenu')}
        </Link>
      </p>
    </>
  );
}

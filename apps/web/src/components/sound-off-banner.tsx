'use client';

import { Icon } from '@tableflow/ui';
import { useTranslations } from 'next-intl';

/**
 * The waiters' board: while the sound is off, a conspicuous, permanent banner
 * says so and is the button that turns it on (browsers block sound until a
 * tap). It disappears only once the sound really runs. Built in A-205 phase
 * 2d, kept by A-208 for the board.
 */
export function SoundOffBanner({
  soundOn,
  onTurnOn,
}: {
  readonly soundOn: boolean;
  readonly onTurnOn: () => void;
}) {
  const t = useTranslations('board');
  if (soundOn) return null;
  return (
    <button type="button" className="sound-off-banner" data-testid="sound-off" onClick={onTurnOn}>
      <Icon name="bell-off" size={22} />
      <span>{t('soundOffBanner')}</span>
    </button>
  );
}

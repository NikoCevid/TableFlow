import { THEME } from '@tableflow/ui/theme';
import type { MetadataRoute } from 'next';

/** Installable waiter dashboard (tablet home screen). */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'TableFlow',
    short_name: 'TableFlow',
    description: 'Narudžbe za osoblje lokala',
    start_url: '/venues',
    scope: '/',
    display: 'standalone',
    orientation: 'any',
    background_color: THEME.browserBar,
    theme_color: THEME.accent,
    lang: 'hr',
    icons: [
      { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
      { src: '/icon-maskable.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'maskable' },
    ],
  };
}

'use client';

import { useEffect } from 'react';

/** The board's dark theme on the whole page while the component is mounted. */
export function useDarkTheme(): void {
  useEffect(() => {
    const root = document.documentElement;
    root.classList.add('tf-theme-dark');
    return () => {
      root.classList.remove('tf-theme-dark');
    };
  }, []);
}

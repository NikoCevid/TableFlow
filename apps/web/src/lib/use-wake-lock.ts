'use client';

import { useEffect, useState } from 'react';

/**
 * Keeps the tablet's screen on while the dashboard is visible, so it never
 * sleeps through a new order. Browsers release the lock when the page is
 * hidden; it is taken again when the page comes back. Unsupported or refused:
 * nothing happens (the alarm and the polling still work).
 */
export function useWakeLock(enabled: boolean): boolean {
  const [held, setHeld] = useState(false);

  useEffect(() => {
    if (!enabled || typeof navigator === 'undefined' || !('wakeLock' in navigator)) return;
    let sentinel: WakeLockSentinel | null = null;
    let stopped = false;

    const acquire = async () => {
      if (document.visibilityState !== 'visible' || sentinel !== null) return;
      try {
        const lock = await navigator.wakeLock.request('screen');
        if (stopped) {
          await lock.release();
          return;
        }
        sentinel = lock;
        setHeld(true);
        lock.addEventListener('release', () => {
          sentinel = null;
          setHeld(false);
        });
      } catch {
        setHeld(false);
      }
    };
    const onVisibility = () => {
      void acquire();
    };

    void acquire();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopped = true;
      document.removeEventListener('visibilitychange', onVisibility);
      void sentinel?.release();
    };
  }, [enabled]);

  return held;
}

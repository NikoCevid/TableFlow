'use client';

import { type PointerEvent, type TouchEvent, useRef } from 'react';

/** How far (px) a finger may move between press and lift and still be a tap. */
export const TAP_SLOP_PX = 24;

/**
 * A button that a finger presses ONCE (A-213, 2). On a phone a finger that
 * moves a few pixels while it presses turns the tap into a scroll: the
 * browser cancels the click, and "Dodaj" needs a second tap. This takes the
 * press itself: the button starts no scroll (`touch-action: none`, set by
 * the caller's class), a touch that is lifted on the button within
 * TAP_SLOP_PX of where it went down activates it at once, and the click the
 * browser would send after that touch is cancelled (as in A-199), so it never
 * runs twice. A mouse and the keyboard use the click as before.
 */
export function useTouchTap(onActivate: () => void, disabled = false) {
  const start = useRef<{ id: number; x: number; y: number } | null>(null);
  const handled = useRef(false);
  return {
    onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
      if (event.pointerType === 'mouse') return;
      start.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
    },
    onPointerCancel: () => {
      start.current = null;
    },
    onPointerUp: (event: PointerEvent<HTMLButtonElement>) => {
      const down = start.current;
      start.current = null;
      if (down?.id !== event.pointerId || disabled) return;
      const moved = Math.hypot(event.clientX - down.x, event.clientY - down.y);
      const box = event.currentTarget.getBoundingClientRect();
      const inside =
        event.clientX >= box.left &&
        event.clientX <= box.right &&
        event.clientY >= box.top &&
        event.clientY <= box.bottom;
      if (moved > TAP_SLOP_PX || !inside) return;
      handled.current = true;
      onActivate();
    },
    onTouchEnd: (event: TouchEvent<HTMLButtonElement>) => {
      // The touch did it: no mouse events and no click after it.
      if (handled.current && event.cancelable) event.preventDefault();
    },
    onClick: () => {
      if (handled.current) {
        handled.current = false;
        return;
      }
      if (!disabled) onActivate();
    },
  };
}

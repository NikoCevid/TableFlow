'use client';

import { type PointerEvent, type TouchEvent, useRef } from 'react';

/** How far (px) a finger may move between press and lift and still be a tap. */
export const TAP_SLOP_PX = 24;

/** A click this soon after a touch that activated is the browser's echo of it. */
const ECHO_MS = 800;

/**
 * A button that a finger presses ONCE (A-213, 2). On a phone a finger that
 * moves a few pixels while it presses turns the tap into a scroll: the
 * browser cancels the click, and "Dodaj" needs a second tap. This takes the
 * press itself: the button starts no scroll (`touch-action: none`, set by
 * the caller's class), and a touch that is lifted on the button within
 * TAP_SLOP_PX of where it went down activates it.
 *
 * It activates on `touchend`, not on `pointerup`: `touchend` first cancels
 * the click the browser would send after the touch (`preventDefault`), and
 * only then does the button act. Acting on `pointerup` closed the sheet
 * before `touchend`, so nothing cancelled the click, and it landed on what
 * now lay under the finger (the basket bar: A-199's ghost click). A click
 * that still arrives within ECHO_MS is ignored, so it never runs twice. A
 * mouse, a pen and the keyboard use the click as before.
 */
export function useTouchTap(onActivate: () => void, disabled = false) {
  const start = useRef<{ id: number; x: number; y: number } | null>(null);
  // The touch qualified as a tap on pointerup; touchend acts on it.
  const pending = useRef(false);
  const touchedAt = useRef(0);
  return {
    onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
      pending.current = false;
      if (event.pointerType !== 'touch') return;
      start.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
    },
    onPointerCancel: () => {
      start.current = null;
      pending.current = false;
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
      pending.current = moved <= TAP_SLOP_PX && inside;
    },
    onTouchEnd: (event: TouchEvent<HTMLButtonElement>) => {
      if (!pending.current) return;
      pending.current = false;
      // No mouse events and no click after this touch: the button acts now.
      if (event.cancelable) event.preventDefault();
      touchedAt.current = Date.now();
      onActivate();
    },
    onClick: () => {
      if (Date.now() - touchedAt.current < ECHO_MS) return;
      if (!disabled) onActivate();
    },
  };
}

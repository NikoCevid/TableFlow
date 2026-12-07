'use client';

import { useEffect } from 'react';

/** Keys that move the focus or act on it: the keyboard is in use. */
const KEYBOARD_KEYS = new Set([
  'Tab',
  'Enter',
  ' ',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

/**
 * The focus ring only for the keyboard (A-213, 7). `:focus-visible` alone
 * still rings a text field tapped on a tablet, and the first button of a
 * dialog opened by a tap; so the page notes how it was last used, on <html>
 * (`data-input="pointer" | "keyboard"`), and the styles hide the ring after
 * a pointer. Typing into a field does not count as keyboard navigation; Tab
 * and the arrows do. Renders nothing.
 */
export function FocusModality() {
  useEffect(() => {
    const root = document.documentElement;
    const set = (mode: 'pointer' | 'keyboard') => {
      if (root.dataset.input !== mode) root.dataset.input = mode;
    };
    const onPointer = () => {
      set('pointer');
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.altKey || event.ctrlKey) return;
      if (!KEYBOARD_KEYS.has(event.key)) return;
      // Space and Enter inside a text field are typing, not navigation.
      const target = event.target;
      const typing =
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target instanceof HTMLTextAreaElement ||
          (target instanceof HTMLInputElement &&
            !['checkbox', 'radio', 'button', 'submit', 'reset', 'range'].includes(target.type)));
      if (typing && (event.key === ' ' || event.key === 'Enter' || event.key.startsWith('Arrow')))
        return;
      set('keyboard');
    };
    document.addEventListener('pointerdown', onPointer, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPointer, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, []);
  return null;
}

'use client';

import {
  type ReactNode,
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
} from 'react';
import { createPortal } from 'react-dom';

/**
 * The guest's page scrolls inside its own box, never the document (A-223, 1).
 *
 * iOS Safari collapses its toolbar when the DOCUMENT scrolls, and then takes
 * the first tap near the bottom of the screen to bring the toolbar back: the
 * basket bar needed two taps. A margin above the bottom edge (A-214's
 * --tf-bottom-gap) was not enough on a real iPhone, and how high Safari's
 * zone reaches is not documented. When the document never scrolls, the toolbar
 * never collapses, and every tap reaches the page.
 *
 * The frame is a column the height of the screen: the scrolling box (header
 * and page), then the dock (the "Dodano: …" message above the basket bar). The
 * dock is part of the column, not laid over it, so it never covers a drink or
 * a price: the list ends where the dock begins.
 */
export const GUEST_SCROLLER_ATTRIBUTE = 'data-guest-scroller';

/** The box the guest's page scrolls in (the document while there is none). */
export function guestScroller(): HTMLElement {
  return (
    document.querySelector<HTMLElement>(`[${GUEST_SCROLLER_ATTRIBUTE}]`) ??
    (document.scrollingElement as HTMLElement | null) ??
    document.documentElement
  );
}

const DockContext = createContext<HTMLElement | null>(null);

export const DockProvider = DockContext.Provider;

/** Puts its children in the dock under the page (rendered nowhere before the dock exists). */
export function GuestDock({ children }: { readonly children: ReactNode }) {
  const dock = useContext(DockContext);
  return dock === null ? null : createPortal(children, dock);
}

/**
 * Where each page's box was scrolled to, for this visit of the site: back on
 * the menu after the basket, the guest is where they left it. A new page load
 * (a QR code scanned again) starts at the top.
 */
const positions = new Map<string, number>();

/** How long a page may take to grow tall enough to go back to its place. */
const RESTORE_WITHIN_MS = 3000;

export function useScrollMemory(scroller: HTMLElement | null, key: string): void {
  useLayoutEffect(() => {
    if (scroller === null) return;
    const target = positions.get(key) ?? 0;
    let restoring = target > 0;
    const tryRestore = () => {
      if (!restoring) return;
      scroller.scrollTo({ top: target, behavior: 'instant' });
      // Reached, or as far as the page reaches when it cannot grow more.
      if (Math.abs(scroller.scrollTop - target) < 2) restoring = false;
    };
    tryRestore();
    // The menu arrives after the frame: go back once the page is tall enough.
    const content = scroller.firstElementChild;
    const observer = new ResizeObserver(tryRestore);
    if (content !== null) observer.observe(content);
    const stop = () => {
      restoring = false;
    };
    const timer = setTimeout(stop, RESTORE_WITHIN_MS);
    // The guest's own finger or wheel wins over a restore still waiting.
    scroller.addEventListener('touchstart', stop, { passive: true });
    scroller.addEventListener('wheel', stop, { passive: true });
    // While going back, anything else that moves the box (the router taking
    // the new page to the top, the list still loading) is undone.
    const save = () => {
      if (restoring) tryRestore();
      else positions.set(key, scroller.scrollTop);
    };
    let frame = requestAnimationFrame(function again() {
      tryRestore();
      if (restoring) frame = requestAnimationFrame(again);
    });
    scroller.addEventListener('scroll', save, { passive: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      scroller.removeEventListener('touchstart', stop);
      scroller.removeEventListener('wheel', stop);
      scroller.removeEventListener('scroll', save);
    };
  }, [scroller, key]);
}

/**
 * The keyboard over a note (A-223, 1). iOS pans the screen to the field it
 * focuses but may leave the document shifted after the keyboard closes, and
 * a field low in the box can stay under the keyboard: the field is brought
 * into the visible part, and the document goes back to the top afterwards.
 */
export function useKeyboardFields(scroller: HTMLElement | null): void {
  useEffect(() => {
    if (scroller === null) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const isField = (target: EventTarget | null): target is HTMLElement =>
      target instanceof HTMLTextAreaElement ||
      (target instanceof HTMLInputElement && target.type !== 'checkbox' && target.type !== 'radio');
    const onFocusIn = (event: FocusEvent) => {
      const field = event.target;
      if (!isField(field)) return;
      clearTimeout(timer);
      // After the keyboard has come up.
      timer = setTimeout(() => {
        const visible = window.visualViewport;
        if (visible === null) return;
        const box = field.getBoundingClientRect();
        const bottom = visible.offsetTop + visible.height;
        if (box.bottom > bottom - 8 || box.top < visible.offsetTop) {
          field.scrollIntoView({ block: 'center', behavior: 'instant' });
        }
      }, 350);
    };
    const onFocusOut = (event: FocusEvent) => {
      if (!isField(event.target)) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (window.scrollY !== 0 && !isField(document.activeElement)) {
          window.scrollTo({ top: 0, behavior: 'instant' });
        }
      }, 100);
    };
    scroller.addEventListener('focusin', onFocusIn);
    scroller.addEventListener('focusout', onFocusOut);
    return () => {
      clearTimeout(timer);
      scroller.removeEventListener('focusin', onFocusIn);
      scroller.removeEventListener('focusout', onFocusOut);
    };
  }, [scroller]);
}

/** Marks what must not end up under the dock once it grows (see useSteadyDock). */
export const KEEP_ABOVE_DOCK_ATTRIBUTE = 'data-keep-above-dock';

/** How long after the last touch the dock may grow (a quick second tap comes sooner). */
const DOCK_SETTLE_MS = 400;

/**
 * The dock does not grow under a finger that is still tapping (A-223, 1). The
 * dock is part of the column, so when the basket bar or "Dodano" appears the
 * box above it gets shorter, and a drink near the bottom would slide under the
 * dock between the two taps of a quick double tap: the second tap would land on
 * the dock. While the guest taps, the dock keeps its height (what is new shows
 * from its bottom, the basket bar first); once the taps stop, it takes its full
 * height, and the control just tapped is brought back into view if the dock
 * now covers it.
 */
export function useSteadyDock(scroller: HTMLElement | null, dock: HTMLElement | null): void {
  useEffect(() => {
    if (scroller === null || dock === null) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const release = () => {
      dock.style.removeProperty('max-height');
      dock.removeAttribute('data-held');
      // What the guest is working with stays above the dock: the control in
      // focus, and what the page marks (such as "Dodaj" under open options).
      const active = document.activeElement;
      const kept = [
        ...(active instanceof HTMLElement && scroller.contains(active) ? [active] : []),
        ...scroller.querySelectorAll<HTMLElement>(`[${KEEP_ABOVE_DOCK_ATTRIBUTE}]`),
      ];
      const limit = scroller.getBoundingClientRect().bottom - 12;
      const below = Math.max(0, ...kept.map((each) => each.getBoundingClientRect().bottom - limit));
      if (below > 0) scroller.scrollBy({ top: below, behavior: 'instant' });
    };
    const hold = () => {
      // Its height now, at every touch: it may have shrunk since the last one.
      dock.style.maxHeight = `${String(dock.offsetHeight)}px`;
      dock.setAttribute('data-held', '');
      clearTimeout(timer);
      timer = setTimeout(release, DOCK_SETTLE_MS);
    };
    scroller.addEventListener('pointerdown', hold, { capture: true, passive: true });
    return () => {
      clearTimeout(timer);
      scroller.removeEventListener('pointerdown', hold, { capture: true });
      release();
    };
  }, [scroller, dock]);
}

/** The frame's two elements, as state: the hooks above run once they exist. */
export function useFrameElements() {
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const [dock, setDock] = useState<HTMLElement | null>(null);
  return { scroller, setScroller, dock, setDock };
}

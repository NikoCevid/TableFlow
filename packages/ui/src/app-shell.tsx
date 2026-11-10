import type { ReactNode } from 'react';

/**
 * The frame of the staff's screens (A-191): a top bar (brand, where you are,
 * status and the user's actions), a side bar of sections and the page. Only
 * layout: the apps bring the links (with their own names and `aria-current`).
 * Below 64rem the side bar goes above the page as a row that scrolls.
 */
export function AppShell({
  brand,
  context,
  actions,
  nav,
  navLabel,
  navFoot,
  children,
}: {
  /** The product's mark, usually a link home. */
  readonly brand: ReactNode;
  /** Where the user is: the venue, the page's title (an `h1` if it is the page's). */
  readonly context?: ReactNode;
  /** Status pills and the user's buttons, on the right. */
  readonly actions?: ReactNode;
  /** The sections: a list of links; none and there is no side bar. */
  readonly nav?: ReactNode;
  readonly navLabel?: string;
  /** Under the sections, at the bottom of the side bar. */
  readonly navFoot?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div className={nav === undefined ? 'tf-shell tf-shell--bare' : 'tf-shell'}>
      <header className="tf-shell__top">
        <div className="tf-shell__brand">{brand}</div>
        {context === undefined ? null : <div className="tf-shell__context">{context}</div>}
        {actions === undefined ? null : <div className="tf-shell__actions">{actions}</div>}
      </header>
      {nav === undefined ? null : (
        <nav className="tf-shell__nav" aria-label={navLabel}>
          {nav}
          {navFoot === undefined ? null : <div className="tf-shell__nav-foot">{navFoot}</div>}
        </nav>
      )}
      <main id="content" className="tf-shell__main">
        {children}
      </main>
    </div>
  );
}

/** The product's word mark: a leaf of a table and the name, in the brand's serif. */
export function Wordmark({ name }: { readonly name: string }) {
  return (
    <span className="tf-wordmark">
      <svg
        className="tf-wordmark__mark"
        viewBox="0 0 24 24"
        width="24"
        height="24"
        aria-hidden="true"
        focusable="false"
      >
        <rect x="4" y="9" width="16" height="4" rx="2" fill="currentColor" />
        <path d="M8 13v6M16 13v6" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
        <circle cx="12" cy="5" r="2" fill="currentColor" />
      </svg>
      <span className="tf-wordmark__name">{name}</span>
    </span>
  );
}

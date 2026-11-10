/**
 * The few colours a page needs outside CSS (the browser's own bars): the same
 * values as the tokens in tokens.css.
 */
export const THEME = {
  /** `theme-color`: the page's background, so the phone's bar blends into it. */
  browserBar: '#f7f5ef',
  /** The installed app's colour (its splash and bar): the accent. */
  accent: '#315c45',
} as const;

import type { UiLocale } from '@tableflow/types';

/**
 * The general kind of device behind a user agent (A-204): what a security
 * notification may say, and what tells a new device from a known one. A
 * closed list on both sides ("computer/chrome"), never the user agent itself.
 */
export type DeviceKind = 'computer' | 'phone' | 'tablet' | 'other';
export type BrowserFamily =
  'chrome' | 'edge' | 'firefox' | 'safari' | 'opera' | 'samsung' | 'other';
export type Device = `${DeviceKind}/${BrowserFamily}`;

function kindOf(ua: string): DeviceKind {
  if (/iPad|Tablet|PlayBook|Silk|Android(?!.*Mobile)/i.test(ua)) return 'tablet';
  if (/iPhone|iPod|Mobile|Android|Windows Phone/i.test(ua)) return 'phone';
  if (/Windows NT|Macintosh|Mac OS X|X11|Linux|CrOS/i.test(ua)) return 'computer';
  return 'other';
}

function browserOf(ua: string): BrowserFamily {
  // Order matters: Edge, Opera and Samsung Internet also say "Chrome", and
  // Chrome also says "Safari".
  if (/Edg(e|A|iOS)?\//.test(ua)) return 'edge';
  if (/OPR\/|Opera/.test(ua)) return 'opera';
  if (ua.includes('SamsungBrowser/')) return 'samsung';
  if (/Firefox\/|FxiOS\//.test(ua)) return 'firefox';
  if (/Chrome\/|CriOS\/|Chromium\//.test(ua)) return 'chrome';
  if (ua.includes('Safari/') && ua.includes('Version/')) return 'safari';
  return 'other';
}

/** The device of a user agent; an unknown or missing one is `other/other`. */
export function deviceOf(userAgent: string | null | undefined): Device {
  if (userAgent === null || userAgent === undefined || userAgent.trim() === '') {
    return 'other/other';
  }
  return `${kindOf(userAgent)}/${browserOf(userAgent)}`;
}

const KIND_LABEL: Readonly<Record<UiLocale, Readonly<Record<DeviceKind, string>>>> = {
  hr: { computer: 'računalo', phone: 'mobitel', tablet: 'tablet', other: 'nepoznat uređaj' },
  en: { computer: 'computer', phone: 'phone', tablet: 'tablet', other: 'unknown device' },
};

const BROWSER_LABEL: Readonly<Record<Exclude<BrowserFamily, 'other'>, string>> = {
  chrome: 'Chrome',
  edge: 'Edge',
  firefox: 'Firefox',
  safari: 'Safari',
  opera: 'Opera',
  samsung: 'Samsung Internet',
};
const OTHER_BROWSER: Readonly<Record<UiLocale, string>> = {
  hr: 'nepoznat preglednik',
  en: 'unknown browser',
};

/** For the mail, in the recipient's language: "računalo, Chrome", "computer, Chrome". */
export function deviceLabel(device: string, locale: UiLocale): string {
  const [kind, browser] = device.split('/');
  const kinds = KIND_LABEL[locale];
  const kindLabel =
    kind !== undefined && Object.hasOwn(kinds, kind) ? kinds[kind as DeviceKind] : kinds.other;
  const browserLabel =
    browser !== undefined && Object.hasOwn(BROWSER_LABEL, browser)
      ? BROWSER_LABEL[browser as keyof typeof BROWSER_LABEL]
      : OTHER_BROWSER[locale];
  return `${kindLabel}, ${browserLabel}`;
}

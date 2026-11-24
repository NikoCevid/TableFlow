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

const KIND_LABEL: Readonly<Record<DeviceKind, string>> = {
  computer: 'računalo',
  phone: 'mobitel',
  tablet: 'tablet',
  other: 'nepoznat uređaj',
};

const BROWSER_LABEL: Readonly<Record<BrowserFamily, string>> = {
  chrome: 'Chrome',
  edge: 'Edge',
  firefox: 'Firefox',
  safari: 'Safari',
  opera: 'Opera',
  samsung: 'Samsung Internet',
  other: 'nepoznat preglednik',
};

/** In Croatian, for the mail: "računalo, Chrome". */
export function deviceLabel(device: string): string {
  const [kind, browser] = device.split('/');
  const kindLabel =
    kind !== undefined && kind in KIND_LABEL ? KIND_LABEL[kind as DeviceKind] : KIND_LABEL.other;
  const browserLabel =
    browser !== undefined && browser in BROWSER_LABEL
      ? BROWSER_LABEL[browser as BrowserFamily]
      : BROWSER_LABEL.other;
  return `${kindLabel}, ${browserLabel}`;
}

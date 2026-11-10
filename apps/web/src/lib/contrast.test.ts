import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The palette's promises (A-191), read from the tokens themselves: text on its
 * backgrounds meets WCAG AA (4.5:1), controls' edges and the focus ring 3:1
 * against every surface they sit on.
 */
const css = readFileSync(
  fileURLToPath(new URL('../../../../packages/ui/src/tokens.css', import.meta.url)),
  'utf8',
);
const root = /:root \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? '';
const token = (name: string): string => {
  const value = new RegExp(`--tf-${name}:\\s*(#[0-9a-fA-F]{6});`).exec(root)?.[1];
  if (value === undefined) throw new Error(`no colour token --tf-${name}`);
  return value;
};

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const ratio = (a: string, b: string) => {
  const [x, y] = [luminance(token(a)), luminance(token(b))];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

const LIGHT = [
  'bg',
  'surface',
  'surface-2',
  'surface-muted',
  'sand-2',
  'accent-soft',
  'warning-soft',
  'info-soft',
  'violet-soft',
  'danger-soft',
];

describe('palette contrast', () => {
  it.each([
    ['text', 'bg'],
    ['text', 'surface-muted'],
    ['text-muted', 'bg'],
    ['text-muted', 'surface'],
    ['text-muted', 'surface-2'],
    ['text-muted', 'surface-muted'],
    ['text-muted', 'sand-2'],
    ['accent-text', 'accent'],
    ['accent-ink', 'accent-soft'],
    ['accent-ink', 'bg'],
    ['warning', 'warning-soft'],
    ['info', 'info-soft'],
    ['violet', 'violet-soft'],
    ['danger', 'danger-soft'],
    ['danger-text', 'danger'],
    ['bar-text', 'bar'],
  ])('%s on %s is at least 4.5:1', (fg, bg) => {
    expect(ratio(fg, bg)).toBeGreaterThanOrEqual(4.5);
  });

  it('form controls have an edge of at least 3:1', () => {
    for (const bg of ['bg', 'surface', 'surface-2']) {
      expect(ratio('border-strong', bg), bg).toBeGreaterThanOrEqual(3);
    }
  });

  it('the focus ring shows on every surface: dark green on the light ones, white on the dark', () => {
    for (const bg of LIGHT) expect(ratio('focus', bg), bg).toBeGreaterThanOrEqual(3);
    for (const bg of ['accent', 'bar', 'danger']) {
      expect(ratio('focus-inner', bg), bg).toBeGreaterThanOrEqual(3);
    }
  });
});

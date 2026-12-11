import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { THEME } from '@tableflow/ui/theme';
import { describe, expect, it } from 'vitest';

/**
 * The palettes' promises (A-191, A-222), read from the tokens themselves: text
 * on its backgrounds meets WCAG AA (4.5:1), controls' edges and the focus ring
 * 3:1 against every surface they sit on, by day and by night.
 */
const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8').replaceAll('\r\n', '\n');
const css = read('../../../../packages/ui/src/tokens.css');

type Tokens = ReadonlyMap<string, string>;
const declarations = (block: string): Tokens =>
  new Map(
    [...block.matchAll(/--tf-([a-z0-9-]+):\s*([^;]+);/g)].map(([, name = '', value = '']) => [
      name,
      value.replace(/\s+/g, ' '),
    ]),
  );
const light = declarations(
  [...css.matchAll(/^:root \{([\s\S]*?)\n\}/gm)].map(([, block = '']) => block).join('\n'),
);
const night = (theme: 'dark' | 'auto'): Tokens =>
  declarations(
    new RegExp(`:root\\[data-theme='${theme}'\\] \\{([\\s\\S]*?)\\n  \\}`).exec(css)?.[1] ?? '',
  );
const dark = night('dark');

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const SURFACES = ['bg', 'surface', 'surface-2', 'surface-muted', 'sand-2'];
const SOFT = ['accent-soft', 'warning-soft', 'info-soft', 'violet-soft', 'danger-soft'];

describe.each([
  ['light', light],
  ['dark', dark],
])('palette contrast, %s', (_theme, tokens) => {
  const token = (name: string): string => {
    const value = tokens.get(name);
    if (value === undefined || !/^#[0-9a-f]{6}$/i.test(value)) {
      throw new Error(`no colour token --tf-${name}`);
    }
    return value;
  };
  const ratio = (a: string, b: string) => {
    const [x, y] = [luminance(token(a)), luminance(token(b))];
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  };

  it.each([
    ['text', 'bg'],
    ['text', 'surface-muted'],
    ['text-muted', 'bg'],
    ['text-muted', 'surface'],
    ['text-muted', 'surface-2'],
    ['text-muted', 'surface-muted'],
    ['text-muted', 'sand-2'],
    ['accent-text', 'accent'],
    ['accent-text', 'accent-hover'],
    ['accent-ink', 'accent-soft'],
    ['accent-ink', 'bg'],
    ['warning', 'warning-soft'],
    ['info', 'info-soft'],
    ['violet', 'violet-soft'],
    ['danger', 'danger-soft'],
    ['danger', 'surface'],
    ['danger-text', 'danger'],
    ['bar-text', 'bar'],
    // The plan: what is written on a table, its pill, a room and the floor.
    ['fp-table-text', 'fp-table'],
    ['fp-new-text', 'fp-new'],
    ['fp-new-light-text', 'fp-new-light'],
    ['fp-new-ink', 'surface'],
    ['fp-accepted-edge', 'surface'],
    ['fp-new-pill-text', 'fp-new-pill'],
    ['fp-accepted-text', 'fp-accepted'],
    ['fp-pill-text', 'fp-pill'],
    ['fp-room-text', 'fp-room'],
    ['fp-bar-text', 'fp-bar'],
    ['fp-label', 'fp-floor'],
  ])('%s on %s is at least 4.5:1', (fg, bg) => {
    expect(ratio(fg, bg)).toBeGreaterThanOrEqual(4.5);
  });

  it('form controls have an edge of at least 3:1', () => {
    for (const bg of ['bg', 'surface', 'surface-2']) {
      expect(ratio('border-strong', bg), bg).toBeGreaterThanOrEqual(3);
      expect(ratio('accent', bg), bg).toBeGreaterThanOrEqual(3);
    }
  });

  it("a table's edge is at least 3:1 on every floor, in every state", () => {
    for (const floor of ['floor', 'wood', 'tile', 'terrace', 'carpet']) {
      for (const edge of ['table-edge', 'new-edge', 'accepted-edge']) {
        expect(ratio(`fp-${edge}`, `fp-${floor}`), `${edge} on ${floor}`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it('the focus ring shows on every surface: one ring on the page, the other on what is filled', () => {
    for (const bg of [...SURFACES, ...SOFT]) {
      expect(ratio('focus', bg), bg).toBeGreaterThanOrEqual(3);
    }
    for (const bg of ['accent', 'bar', 'danger']) {
      expect(ratio('focus-inner', bg), bg).toBeGreaterThanOrEqual(3);
    }
  });
});

describe('night mode (A-222)', () => {
  it('is one palette, chosen or by the device, for the screen only', () => {
    expect(dark.size).toBeGreaterThan(60);
    expect([...night('auto')]).toEqual([...dark]);
    expect(css).toContain("@media screen {\n  :root[data-theme='dark'] {");
    expect(css).toContain(
      "@media screen and (prefers-color-scheme: dark) {\n  :root[data-theme='auto'] {",
    );
  });

  it('gives every colour a night value, except what is always printed on white', () => {
    const colours = [...light]
      .filter(([, value]) => /#[0-9a-f]{3,8}\b|rgba?\(/i.test(value))
      .map(([name]) => name);
    expect(colours.filter((name) => !dark.has(name)).sort()).toEqual([
      'print-bg',
      'print-text',
      'qr-bg',
    ]);
  });

  it("the browser's own bar has the page's colours", () => {
    expect(THEME.browserBar).toBe(light.get('bg'));
    expect(THEME.browserBarDark).toBe(dark.get('bg'));
  });

  it('no rule has a colour of its own: only tokens know colours', () => {
    const colour = /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i;
    const rules = (text: string) =>
      text
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .split('\n')
        .filter((line) => !/^\s*--tf-/.test(line) && colour.test(line));
    expect(rules(css)).toEqual([]);
    expect(rules(read('../app/globals.css'))).toEqual([]);
  });
});

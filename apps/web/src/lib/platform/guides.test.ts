import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import hr from '../../../messages/hr.json' with { type: 'json' };
import { GUIDES, type Guide, standSheets } from './guides.ts';

const screenWords = new Set<string>();
const collect = (node: unknown): void => {
  if (typeof node === 'string') screenWords.add(node);
  else Object.values(node as Record<string, unknown>).forEach(collect);
};
collect(hr);

describe('printed guides (A-218)', () => {
  it.each(Object.entries(GUIDES) as [string, Guide][])(
    '%s: 4 to 6 steps, each with a picture that is there',
    (_name, guide) => {
      expect(guide.steps.length).toBeGreaterThanOrEqual(4);
      expect(guide.steps.length).toBeLessThanOrEqual(6);
      for (const step of guide.steps) {
        const file = new URL(`../../../public/guides/${step.shot}.jpg`, import.meta.url);
        expect(existsSync(file), step.shot).toBe(true);
        // Small enough for a café's connection, and a real JPEG.
        const bytes = readFileSync(file);
        expect(bytes.subarray(0, 2).toString('hex')).toBe('ffd8');
        expect(bytes.length).toBeLessThan(200_000);
        expect(step.alt).not.toBe('');
      }
    },
  );

  it('what is quoted is written on the screen exactly so', () => {
    for (const guide of Object.values(GUIDES) as Guide[]) {
      for (const { text } of guide.steps) {
        for (const [, word = ''] of text.matchAll(/„([^“]+)“/g)) {
          expect(screenWords.has(word), word).toBe(true);
        }
      }
    }
  });
});

describe('standSheets (A-218)', () => {
  const table = (number: string, active = true, hasActiveQrCode = true) => ({
    number,
    active,
    hasActiveQrCode,
  });
  it('four stands to a sheet, by the number of the table', () => {
    const { sheets } = standSheets(['10', '2', '1', '4', '3'].map((number) => table(number)));
    expect(sheets.map((sheet) => sheet.map(({ number }) => number))).toEqual([
      ['1', '2', '3', '4'],
      ['10'],
    ]);
  });
  it('no stand for a table without a code (it is named) or out of use (it is not)', () => {
    const { sheets, without } = standSheets([
      table('1'),
      table('2', true, false),
      table('3', false, false),
      table('4', false, true),
    ]);
    expect(sheets.flat().map(({ number }) => number)).toEqual(['1']);
    expect(without.map(({ number }) => number)).toEqual(['2']);
  });
  it('no tables, no sheets', () => {
    expect(standSheets([])).toEqual({ sheets: [], without: [] });
  });
});

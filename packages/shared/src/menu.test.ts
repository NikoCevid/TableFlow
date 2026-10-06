import { describe, expect, it } from 'vitest';
import {
  IMAGE_UPLOAD,
  STORED_IMAGE_CONTENT_TYPE,
  isSelectionSatisfiable,
  isSelectionValid,
  sniffImageType,
} from './menu.ts';

const bytes = (...values: number[]) => new Uint8Array(values);
const text = (value: string) => new TextEncoder().encode(value);

describe('sniffImageType', () => {
  it('recognises the three accepted formats by their signature', () => {
    expect(sniffImageType(bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0x10))).toBe('image/jpeg');
    expect(sniffImageType(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0))).toBe(
      'image/png',
    );
    expect(sniffImageType(new Uint8Array([...text('RIFF'), 1, 2, 3, 4, ...text('WEBPVP8 ')]))).toBe(
      'image/webp',
    );
  });

  it.each([
    ['empty', new Uint8Array()],
    ['one byte', bytes(0xff)],
    ['SVG', text('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ['SVG with an XML prolog', text('<?xml version="1.0"?><svg/>')],
    ['HTML', text('<!doctype html><script>alert(1)</script>')],
    ['GIF', text('GIF89a')],
    ['TIFF', bytes(0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0)],
    ['HEIF', new Uint8Array([0, 0, 0, 0x18, ...text('ftypheic')])],
    ['PDF', text('%PDF-1.7')],
    ['RIFF that is not WebP (WAV)', new Uint8Array([...text('RIFF'), 1, 2, 3, 4, ...text('WAVE')])],
    ['a truncated PNG signature', bytes(0x89, 0x50, 0x4e, 0x47)],
    ['a JPEG signature preceded by whitespace', bytes(0x20, 0xff, 0xd8, 0xff)],
  ])('refuses %s', (_name, value) => {
    expect(sniffImageType(value)).toBeUndefined();
  });

  it('never accepts SVG and stores WebP', () => {
    expect(IMAGE_UPLOAD.contentTypes).toEqual(['image/jpeg', 'image/png', 'image/webp']);
    expect(STORED_IMAGE_CONTENT_TYPE).toBe('image/webp');
  });
});

describe('modifier selection rules', () => {
  it('a group is satisfiable when it offers at least minSelect choosable modifiers', () => {
    expect(isSelectionSatisfiable({ minSelect: 0, maxSelect: 3 }, 0)).toBe(true);
    expect(isSelectionSatisfiable({ minSelect: 1, maxSelect: 1 }, 0)).toBe(false);
    expect(isSelectionSatisfiable({ minSelect: 2, maxSelect: 3 }, 1)).toBe(false);
    expect(isSelectionSatisfiable({ minSelect: 2, maxSelect: 3 }, 2)).toBe(true);
  });

  it('a choice is valid within [min, max] and without repeats', () => {
    const rule = { minSelect: 1, maxSelect: 2 };
    expect(isSelectionValid(rule, [])).toBe(false);
    expect(isSelectionValid(rule, ['a'])).toBe(true);
    expect(isSelectionValid(rule, ['a', 'b'])).toBe(true);
    expect(isSelectionValid(rule, ['a', 'b', 'c'])).toBe(false);
    expect(isSelectionValid(rule, ['a', 'a'])).toBe(false);
    expect(isSelectionValid({ minSelect: 0, maxSelect: 1 }, [])).toBe(true);
  });
});

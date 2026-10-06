import { describe, expect, it } from 'vitest';
import {
  IMAGE_UPLOAD,
  STORED_IMAGE_CONTENT_TYPE,
  isGroupInEffect,
  isProductOrderable,
  isSelectionSatisfiable,
  isSelectionValid,
  selectableModifiers,
  sniffImageType,
  visibleModifiers,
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

describe('what a guest is offered', () => {
  const on = { active: true, available: true };
  const soldOut = { active: true, available: false };
  const hidden = { active: false, available: true };
  const product = { active: true, available: true };
  const group = (
    minSelect: number,
    maxSelect: number,
    modifiers: (typeof on)[],
    active = true,
  ) => ({
    active,
    minSelect,
    maxSelect,
    modifiers,
  });

  it('visible modifiers are the active ones; selectable ones are also available', () => {
    const modifiers = [on, soldOut, hidden, { active: false, available: false }];
    expect(visibleModifiers({ modifiers })).toEqual([on, soldOut]);
    expect(selectableModifiers({ modifiers })).toEqual([on]);
  });

  it('an inactive group is not in effect', () => {
    expect(isGroupInEffect(group(1, 1, [on]))).toBe(true);
    expect(isGroupInEffect(group(1, 1, [on], false))).toBe(false);
  });

  it('a product without groups is orderable exactly when it is active and available', () => {
    expect(isProductOrderable(product, [])).toBe(true);
    expect(isProductOrderable({ active: true, available: false }, [])).toBe(false);
    expect(isProductOrderable({ active: false, available: true }, [])).toBe(false);
  });

  it('optional groups never block a product, even when empty or sold out', () => {
    expect(isProductOrderable(product, [group(0, 1, []), group(0, 3, [soldOut, hidden])])).toBe(
      true,
    );
  });

  it('a required group blocks the product unless enough modifiers are selectable', () => {
    expect(isProductOrderable(product, [group(1, 1, [on])])).toBe(true);
    expect(isProductOrderable(product, [group(1, 1, [])])).toBe(false);
    expect(isProductOrderable(product, [group(1, 1, [soldOut])])).toBe(false);
    expect(isProductOrderable(product, [group(1, 1, [hidden])])).toBe(false);
    expect(isProductOrderable(product, [group(2, 3, [on, soldOut])])).toBe(false);
    expect(isProductOrderable(product, [group(2, 3, [on, on])])).toBe(true);
    // One blocking group is enough.
    expect(isProductOrderable(product, [group(1, 1, [on]), group(1, 2, [soldOut])])).toBe(false);
  });

  it('a required group that is switched off does not block the product', () => {
    expect(isProductOrderable(product, [group(1, 1, [], false)])).toBe(true);
  });
});

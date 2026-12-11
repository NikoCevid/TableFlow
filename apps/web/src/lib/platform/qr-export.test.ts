import { describe, expect, it } from 'vitest';
import { readOmitted } from './qr-export.ts';

describe('readOmitted', () => {
  it('reads the tables left out of the ZIP, by reason', () => {
    const header = encodeURIComponent(JSON.stringify({ no_image: ['4', 'Šank 1'], no_code: [] }));
    expect(readOmitted(header)).toEqual({ no_image: ['4', 'Šank 1'] });
  });

  it.each([null, '', '%', 'null', '{"other":["1"]}'])('takes %s as nothing left out', (header) => {
    expect(readOmitted(header)).toEqual({});
  });
});

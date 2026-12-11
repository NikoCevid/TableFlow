import { describe, expect, it } from 'vitest';
import { fileNamePart, isTestAddress, qrFileNames } from './qr-print.ts';

describe('isTestAddress', () => {
  it('only production on a public https name is the real thing', () => {
    expect(isTestAddress('https://app.tableflow.hr', 'production')).toBe(false);
    expect(isTestAddress('https://naruci.kafic.com', 'production')).toBe(false);
  });

  it.each([
    ['https://app.tableflow.hr', 'staging'],
    ['https://app.tableflow.hr', 'development'],
    ['http://app.tableflow.hr', 'production'],
    ['https://localhost:8443', 'production'],
    ['https://192.168.137.1:8443', 'production'],
    ['https://[::1]:8443', 'production'],
    ['https://tablet', 'production'],
    ['https://kafic.local', 'production'],
    ['https://app.tableflow.example', 'production'],
    ['not a url', 'production'],
  ])('%s in %s is a test', (origin, appEnv) => {
    expect(isTestAddress(origin, appEnv)).toBe(true);
  });
});

describe('qrFileNames', () => {
  it('pads numbers so that files sort as the tables do', () => {
    expect(qrFileNames('Kafić Demo', ['1', '7', '12'])).toEqual([
      'kafic-demo-stol-01',
      'kafic-demo-stol-07',
      'kafic-demo-stol-12',
    ]);
    expect(qrFileNames('Kafić Demo', ['7', '120'])).toEqual([
      'kafic-demo-stol-007',
      'kafic-demo-stol-120',
    ]);
  });

  it('keeps letters readable, and no two tables share a file', () => {
    expect(qrFileNames('Đir & Šank', ['Šank 1', 'sank-1', 'T2', '★'])).toEqual([
      'dir-sank-stol-sank-01',
      'dir-sank-stol-sank-01-2',
      'dir-sank-stol-t02',
      'dir-sank-stol-x',
    ]);
    expect(qrFileNames('★', ['1'])).toEqual(['kafic-stol-01']);
  });

  it('a name cannot leave its folder', () => {
    expect(fileNamePart('../../etc/passwd')).toBe('etc-passwd');
  });
});

import { Writable } from 'node:stream';
import { DEFAULT_RATE_LIMITS } from '../src/infra/rate-limit/rate-limiter.ts';
import { qrExportViewSchema } from '@tableflow/validation';
import { MAX_TABLES_PER_QR_EXPORT, uuidv7 } from '@tableflow/shared';
import { strFromU8, unzipSync } from 'fflate';
import jsQR from 'jsqr';
import sharp from 'sharp';
import type supertest from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '../src/infra/logging/logger.ts';
import { qrImageKey } from '../src/infra/storage/storage-provider.ts';
import { renderQrPng } from '../src/modules/tables/qr-image.ts';
import {
  API,
  type CreatedTable,
  type TestApp,
  type VenueWithUsers,
  WEB_ORIGIN,
  browser,
  createTable,
  createTestApp,
  createVenue,
  deleteTable,
  revokeQr,
  rotateQr,
  scan,
  signIn,
  tokenOfQrUrl,
} from './support/harness.ts';

/** The print shop's ZIP (A-221), against the real application. */
let t: TestApp;
let a: VenueWithUsers;
let b: VenueWithUsers;
let platform: supertest.Agent;
const lines: string[] = [];

const exportOf = (agent: supertest.Agent, body: object = {}, venueId = a.venueId) =>
  agent
    .post(`${API}/venues/${venueId}/qr-export`)
    .set(browser)
    .send(body)
    .buffer(true)
    .parse((res, callback) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        callback(null, Buffer.concat(chunks));
      });
    });
const filesOf = (response: supertest.Response) => unzipSync(response.body as Buffer);
const omittedOf = (response: supertest.Response): unknown =>
  JSON.parse(decodeURIComponent(response.headers['x-qr-export-omitted'] ?? ''));
const errorOf = (response: supertest.Response): unknown =>
  (JSON.parse((response.body as Buffer).toString('utf8')) as { error: unknown }).error;

async function decode(image: Uint8Array | undefined): Promise<string> {
  const { data, info } = await sharp(Buffer.from(image ?? []), { density: 300 })
    .flatten({ background: '#ffffff' })
    .resize({ width: 800 })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return jsQR(new Uint8ClampedArray(data), info.width, info.height)?.data ?? '';
}

beforeAll(async () => {
  // The application refuses to load SVG (uploads); here it is what we have to look at.
  sharp.unblock({ operation: ['VipsForeignLoadSvg'] });
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      lines.push(chunk.toString('utf8'));
      done();
    },
  });
  t = await createTestApp({
    database: 'qr_export',
    logger: createLogger('debug', stream),
    rateLimits: { qrExportPerUser: { limit: 12, windowSeconds: 3600 } },
  });
  a = await createVenue(t, 'A');
  b = await createVenue(t, 'B');
  platform = await signIn(t, a.platform.email);
  await t.db.owner.query(`UPDATE venues SET name = 'Kafić Demo' WHERE id = $1`, [a.venueId]);
});

afterAll(async () => {
  await t.close();
});

describe('QR codes for the print shop', () => {
  let tables: Record<string, CreatedTable>;
  let fresh: string;
  let response: supertest.Response;
  let files: Record<string, Uint8Array>;

  beforeAll(async () => {
    // Whatever the fixture made is not part of this café.
    await t.db.owner.query(`UPDATE tables SET active = false WHERE venue_id = $1`, [a.venueId]);
    tables = {};
    for (const number of ['21', '22', '23', '24', '25', '26', '110', 'Šank 1']) {
      tables[number] = await createTable(platform, a.venueId, { number });
    }
    const id = (number: string) => tables[number]?.id ?? '';
    // 22: a new code. 23: none. 24: the picture is lost. 25: out of use. 26: an old address.
    const rotated = await rotateQr(platform, a.venueId, id('22'));
    fresh = tokenOfQrUrl((rotated.body as { url: string }).url);
    await revokeQr(platform, a.venueId, id('23'));
    await t.storage.delete(qrImageKey(a.venueId, tables['24']?.qrCodeId ?? ''));
    await t.db.owner.query(`UPDATE tables SET active = false WHERE id = $1`, [id('25')]);
    await t.storage.put(
      qrImageKey(a.venueId, tables['26']?.qrCodeId ?? ''),
      await renderQrPng(`https://stara-adresa.example/t/${tables['26']?.token ?? ''}`),
      { contentType: 'image/png' },
    );
    await t.db.owner.query(`UPDATE tables SET name = 'Uz prozor' WHERE id = $1`, [id('21')]);
    lines.length = 0;
    response = await exportOf(platform);
    files = filesOf(response);
  });

  it('says before the download where the codes lead and which tables have one', async () => {
    const view = await platform.get(`${API}/venues/${a.venueId}/qr-export`);
    expect(view.status).toBe(200);
    expect(qrExportViewSchema.safeParse(view.body).success).toBe(true);
    expect(view.body).toMatchObject({ address: WEB_ORIGIN, testAddress: true });
    expect(
      (view.body as { tables: { number: string; hasActiveQrCode: boolean }[] }).tables.map(
        ({ number, hasActiveQrCode }) => [number, hasActiveQrCode],
      ),
    ).toEqual([
      ['21', true],
      ['22', true],
      ['23', false],
      ['24', true],
      ['26', true],
      ['110', true],
      ['Šank 1', true],
    ]);
  });

  it('holds exactly the tables in use with a working code', () => {
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('application/zip');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['content-disposition']).toBe(
      'attachment; filename="kafic-demo-qr-kodovi.zip"',
    );
    const names = ['021', '022', '110', 'sank-001'].map((label) => `kafic-demo-stol-${label}`);
    expect(Object.keys(files).sort()).toEqual(
      [
        ...names.flatMap((name) => [`${name}.svg`, `${name}.png`, `naljepnice/${name}.svg`]),
        'UPUTE-ZA-TISKARU.txt',
        'popis-stolova.csv',
      ].sort(),
    );
  });

  it('names what was left out, in the answer and in the list', () => {
    expect(omittedOf(response)).toEqual({
      no_code: ['23'],
      no_image: ['24'],
      old_address: ['26'],
    });
    expect(
      strFromU8(files['popis-stolova.csv'] ?? new Uint8Array())
        .split('\r\n')
        .slice(1),
    ).toEqual([
      '21;Uz prozor;kafic-demo-stol-021.svg;',
      '22;;kafic-demo-stol-022.svg;',
      '23;;;izostavljen: stol nema aktivan QR kod',
      '24;;;izostavljen: slika QR koda ne može se učitati',
      '26;;;izostavljen: QR kod vodi na staru adresu',
      '110;;kafic-demo-stol-110.svg;',
      'Šank 1;;kafic-demo-stol-sank-001.svg;',
      '',
    ]);
  });

  it('every picture opens its own table, the same one as the code on the stand', async () => {
    for (const [number, name, token] of [
      ['21', 'kafic-demo-stol-021', tables['21']?.token],
      ['22', 'kafic-demo-stol-022', fresh],
      ['Šank 1', 'kafic-demo-stol-sank-001', tables['Šank 1']?.token],
    ] as const) {
      const tableId = tables[number]?.id ?? '';
      const stand = await platform
        .get(`${API}/venues/${a.venueId}/tables/${tableId}/qr/image`)
        .buffer(true)
        .parse((res, callback) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            callback(null, Buffer.concat(chunks));
          });
        });
      expect(stand.status, (stand.body as Buffer).toString('utf8').slice(0, 300)).toBe(200);
      const expected = `${WEB_ORIGIN}/t/${token ?? ''}`;
      expect(await decode(stand.body as Buffer), `stand ${number}`).toBe(expected);
      for (const file of [`${name}.svg`, `${name}.png`, `naljepnice/${name}.svg`]) {
        expect(files[file]?.length, file).toBeGreaterThan(0);
        expect(await decode(files[file]), file).toBe(expected);
      }
      const guest = t.request();
      expect((await scan(t, token ?? '', guest)).status).toBe(201);
      const session = await guest.get(`${API}/guest/session`);
      expect(JSON.stringify(session.body)).toContain(`"${number}"`);
    }
  });

  it('a replaced code is not in it', async () => {
    expect(await decode(files['kafic-demo-stol-022.png'])).not.toContain(
      tables['22']?.token ?? 'missing',
    );
  });

  it('no name, text, log line or audit entry carries a token', async () => {
    const audit = await t.db.owner.query<{ dump: string }>(
      `SELECT coalesce(json_agg(l), '[]')::text AS dump FROM audit_logs l WHERE action = 'qr.exported'`,
    );
    const readable = [
      ...Object.keys(files),
      ...Object.entries(files)
        .filter(([name]) => !name.endsWith('.png'))
        .map(([, content]) => strFromU8(content)),
      JSON.stringify(response.headers),
      audit.rows[0]?.dump ?? '',
      lines.join('\n'),
    ].join('\n');
    // Proof that the log was watched at all.
    expect(lines.join('')).toContain('/qr-export');
    for (const token of [...Object.values(tables).map((table) => table.token), fresh]) {
      expect(token.length).toBeGreaterThan(40);
      expect(readable).not.toContain(token);
      expect(readable).not.toContain(token.slice(0, 8));
    }
  });

  it('says in the instructions that this is a test address', () => {
    expect(strFromU8(files['UPUTE-ZA-TISKARU.txt'] ?? new Uint8Array())).toContain(
      'Ovi kodovi vode na testnu adresu i neće raditi u kafiću.',
    );
  });

  it('is audited: who, which café, how many tables, when', async () => {
    const { rows } = await t.db.owner.query(
      `SELECT venue_id, actor_type, actor_user_id, entity_type, entity_id, before, after, created_at
         FROM audit_logs WHERE action = 'qr.exported'`,
    );
    expect(rows).toEqual([
      {
        venue_id: a.venueId,
        actor_type: 'PLATFORM',
        actor_user_id: a.platform.id,
        entity_type: 'venue',
        entity_id: a.venueId,
        before: null,
        after: { tables: 4, omitted: 3 },
        created_at: expect.any(Date),
      },
    ]);
  });

  it('takes only the chosen tables', async () => {
    const chosen = await exportOf(platform, { tableIds: [tables['110']?.id] });
    expect(chosen.status).toBe(200);
    expect(Object.keys(filesOf(chosen)).filter((name) => name.endsWith('.png'))).toEqual([
      'kafic-demo-stol-110.png',
    ]);
    expect(omittedOf(chosen)).toEqual({});
  });

  it('makes no ZIP without a single code', async () => {
    const none = await exportOf(platform, { tableIds: [tables['23']?.id] });
    expect(none.status).toBe(409);
    expect(errorOf(none)).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'no_printable_codes', omitted: { no_code: ['23'] } },
    });
  });

  it('refuses a table of another café, one out of use and too long a list', async () => {
    const theirs = await createTable(platform, b.venueId, { number: '77' });
    expect((await exportOf(platform, { tableIds: [theirs.id] })).status).toBe(404);
    expect((await exportOf(platform, { tableIds: [tables['25']?.id] })).status).toBe(404);
    await deleteTable(platform, b.venueId, theirs.id);
    expect((await exportOf(platform, { tableIds: [theirs.id] }, b.venueId)).status).toBe(404);
    const many = Array.from({ length: MAX_TABLES_PER_QR_EXPORT + 1 }, () => uuidv7());
    expect((await exportOf(platform, { tableIds: many })).status).toBe(422);
    expect((await exportOf(platform, { tableIds: [] })).status).toBe(422);
  });

  it('is the platform’s alone: 403 for the owner and a waiter, 404 for anyone else', async () => {
    for (const [email, status] of [
      [a.owner.email, 403],
      [a.waiter.email, 403],
      [b.owner.email, 404],
    ] as const) {
      const agent = await signIn(t, email);
      expect((await exportOf(agent)).status, email).toBe(status);
      expect((await agent.get(`${API}/venues/${a.venueId}/qr-export`)).status, email).toBe(status);
    }
    expect((await exportOf(t.request())).status).toBe(401);
    expect((await exportOf(platform, {}, uuidv7())).status).toBe(404);
  });

  it('is rate limited', async () => {
    expect(DEFAULT_RATE_LIMITS.qrExportPerUser).toEqual({ limit: 20, windowSeconds: 3600 });
    let last = 200;
    for (let attempt = 0; attempt < 12 && last !== 429; attempt += 1) {
      last = (await exportOf(platform, { tableIds: [tables['110']?.id] })).status;
    }
    expect(last).toBe(429);
  });
});

import { createPrismaClient } from '@tableflow/database';
import { uuidv7 } from '@tableflow/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOGGER } from '../src/common/tokens.ts';
import { BackgroundTasks } from '../src/infra/background-tasks.service.ts';
import { Db } from '../src/infra/db/db.service.ts';
import type { EmailMessage } from '../src/infra/email/email-provider.ts';
import { Mailer } from '../src/infra/email/mailer.service.ts';
import type { AppLogger } from '../src/infra/logging/logger.ts';
import { deviceLabel, deviceOf } from '../src/modules/auth/device.ts';
import { SecurityNotices } from '../src/modules/auth/security-notices.service.ts';
import {
  API,
  PASSWORD,
  type TestApp,
  type VenueWithUsers,
  WEB_ORIGIN,
  browser,
  createTestApp,
  addMember,
  createUser,
  createVenue,
  totpCode,
} from './support/harness.ts';

/**
 * A-204: an OWNER or MANAGER (no second factor required since A-192) is told
 * by e-mail of a sign-in from a new device, a changed password, and a second
 * factor turned on or off. Never an IP address, a token or the user agent.
 */

const CHROME_WINDOWS =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const FIREFOX_WINDOWS =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0';
const SAFARI_IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';

let t: TestApp;
let venue: VenueWithUsers;
let counter = 0;

beforeAll(async () => {
  // One proxy hop, so that the tests can come from different addresses.
  t = await createTestApp({ database: 'security_notices', env: { TRUST_PROXY_HOPS: '1' } });
});

afterAll(async () => {
  await t.close();
});

beforeEach(async () => {
  counter += 1;
  venue = await createVenue(t, `Notices${String(counter)}`);
  await t.drain();
  t.emails.clear();
});

/** A further OWNER of the venue, with credentials (A-213: owners are told; no MANAGER). */
const secondOwner = async () => {
  const user = await createUser(t, `owner2-${String(counter)}@example.test`, 'Drugi vlasnik');
  await addMember(t, venue.venueId, user.id, 'OWNER');
  return user;
};

const login = async (email: string, userAgent: string, ip: string, password = PASSWORD) => {
  const agent = t.request();
  const response = await agent
    .post(`${API}/auth/login`)
    .set(browser)
    .set('User-Agent', userAgent)
    .set('X-Forwarded-For', ip)
    .send({ email, password });
  expect(response.status).toBe(200);
  await t.drain();
  return { agent, response };
};

const notices = (to: string): EmailMessage[] =>
  t.emails.sent.filter((message) => message.to === to && message.kind === 'security_notice');

describe('a sign-in from a new device', () => {
  it('is told to an owner once per device and address within 30 days, with the time and the kind of device only', async () => {
    const email = venue.owner.email;
    const { response } = await login(email, CHROME_WINDOWS, '203.0.113.10');
    expect(notices(email)).toHaveLength(1);
    const [mail] = notices(email);
    expect(mail?.subject).toBe('TableFlow: prijava s novog uređaja');
    expect(mail?.text).toContain('Uređaj: računalo, Chrome');
    expect(mail?.text).toMatch(/Vrijeme: \d{1,2}\. \d{1,2}\. \d{4}\./);
    expect(mail?.text).toContain(`Nisam to bio ja`);
    expect(mail?.text).toContain(`${WEB_ORIGIN}/forgot-password`);
    // Nothing that identifies the connection or the session.
    const cookie = String(response.headers['set-cookie']);
    for (const secret of ['203.0.113.10', CHROME_WINDOWS, 'Windows NT', cookie.slice(0, 40)]) {
      expect(mail?.text).not.toContain(secret);
    }

    // The same browser from the same address: known.
    await login(email, CHROME_WINDOWS, '203.0.113.10');
    expect(notices(email)).toHaveLength(1);
    // Another browser, or another address: new.
    await login(email, FIREFOX_WINDOWS, '203.0.113.10');
    await login(email, CHROME_WINDOWS, '198.51.100.20');
    await login(email, SAFARI_IPHONE, '198.51.100.20');
    expect(notices(email).map((message) => /Uređaj: (.*)/.exec(message.text)?.[1])).toEqual([
      'računalo, Chrome',
      'računalo, Firefox',
      'računalo, Chrome',
      'mobitel, Safari',
    ]);
  });

  it('a session older than 30 days does not make a device known', async () => {
    const email = (await secondOwner()).email;
    await login(email, CHROME_WINDOWS, '203.0.113.11');
    // The application's clock decides what "within 30 days" is.
    t.clock.advance(31 * 86_400_000);
    await login(email, CHROME_WINDOWS, '203.0.113.11');
    expect(notices(email)).toHaveLength(2);
  });

  it('waiters get nothing', async () => {
    for (const person of [venue.waiter, venue.secondWaiter]) {
      await login(person.email, CHROME_WINDOWS, '203.0.113.12');
      expect(notices(person.email)).toEqual([]);
    }
  });

  it('the stored row holds the kind, the device and the time: no address, no user agent', async () => {
    await login(venue.owner.email, SAFARI_IPHONE, '203.0.113.13');
    const rows = await t.db.owner.query<Record<string, unknown>>(
      'SELECT * FROM security_notifications WHERE user_id = $1',
      [venue.owner.id],
    );
    expect(rows.rows).toHaveLength(1);
    expect(Object.keys(rows.rows[0] ?? {}).sort()).toEqual([
      'attempts',
      'claimed_at',
      'device',
      'id',
      'kind',
      'occurred_at',
      'sent_at',
      'user_id',
    ]);
    expect(rows.rows[0]).toMatchObject({ kind: 'NEW_DEVICE', device: 'phone/safari' });
    expect(rows.rows[0]?.sent_at).not.toBeNull();
  });
});

describe('a changed password and a second factor turned on or off', () => {
  it('the password changed in "Moj račun", and by a reset link', async () => {
    const email = venue.owner.email;
    const { agent } = await login(email, CHROME_WINDOWS, '203.0.113.20');
    t.emails.clear();
    const change = await agent
      .post(`${API}/auth/password/change`)
      .set(browser)
      .set('User-Agent', CHROME_WINDOWS)
      .send({ currentPassword: PASSWORD, newPassword: 'another-long-password-1' });
    expect(change.status).toBe(204);
    await t.drain();
    expect(notices(email).map((message) => message.subject)).toEqual([
      'TableFlow: lozinka je promijenjena',
    ]);

    expect(
      (await t.request().post(`${API}/auth/password/forgot`).set(browser).send({ email })).status,
    ).toBe(202);
    await t.drain();
    const reset = t.emails.sent.findLast((message) => message.kind === 'password_reset');
    const token = /#token=([A-Za-z0-9_-]{43})/.exec(reset?.text ?? '')?.[1];
    expect(token).toBeDefined();
    const done = await t
      .request()
      .post(`${API}/auth/password/reset`)
      .set(browser)
      .set('User-Agent', SAFARI_IPHONE)
      .send({ token, newPassword: 'a-third-long-password-2' });
    expect(done.status).toBe(204);
    await t.drain();
    expect(notices(email).map((message) => message.subject)).toEqual([
      'TableFlow: lozinka je promijenjena',
      'TableFlow: lozinka je promijenjena',
    ]);
    expect(notices(email)[1]?.text).toContain('Uređaj: mobitel, Safari');
  });

  it('a second factor turned on and off', async () => {
    const email = (await secondOwner()).email;
    const { agent } = await login(email, FIREFOX_WINDOWS, '203.0.113.21');
    t.emails.clear();
    const start = await agent.post(`${API}/auth/mfa/enroll/start`).set(browser);
    const secret = start.body.secret as string;
    const confirm = await agent
      .post(`${API}/auth/mfa/enroll/confirm`)
      .set(browser)
      .set('User-Agent', FIREFOX_WINDOWS)
      .send({ code: totpCode(t, secret) });
    expect(confirm.status).toBe(200);
    await t.drain();
    t.clock.advance(61_000);
    const off = await agent
      .post(`${API}/auth/mfa/disable`)
      .set(browser)
      .set('User-Agent', FIREFOX_WINDOWS)
      .send({ password: PASSWORD, code: totpCode(t, secret) });
    expect(off.status).toBe(204);
    await t.drain();
    expect(notices(email).map((message) => message.subject)).toEqual([
      'TableFlow: drugi faktor je uključen',
      'TableFlow: drugi faktor je isključen',
    ]);
    for (const message of notices(email)) {
      expect(message.text).toContain('Uređaj: računalo, Firefox');
      expect(message.text).not.toContain(secret);
    }
  });
});

describe('delivery', () => {
  it('a failed delivery is not lost: it is sent again after the lease, once', async () => {
    const email = venue.owner.email;
    t.emails.failNext = true;
    await login(email, CHROME_WINDOWS, '203.0.113.30');
    expect(notices(email)).toEqual([]);
    const service = t.app.get(SecurityNotices);
    // Within the lease nothing is taken again.
    expect(await service.deliver()).toBe(0);
    await t.db.owner.query(
      `UPDATE security_notifications SET claimed_at = now() - interval '10 minutes' WHERE user_id = $1`,
      [venue.owner.id],
    );
    expect(await service.deliver()).toBe(1);
    expect(await service.deliver()).toBe(0);
    expect(notices(email)).toHaveLength(1);
  });

  it('two API instances sending at once: 20 notifications, exactly 20 mails, each once', async () => {
    // Each instance with its own connection pool, as two API processes have.
    const pool = createPrismaClient({ connectionString: t.db.appUrl, maxConnections: 5 });
    const instance = (db: Db) =>
      new SecurityNotices(
        db,
        t.app.get(Mailer),
        t.app.get(BackgroundTasks),
        t.app.get<symbol, AppLogger>(LOGGER),
      );
    const one = instance(t.app.get(Db));
    const two = instance(new Db(pool));
    // The app's own minute sweep would be a third sender: paused here.
    const app = t.app.get(SecurityNotices);
    app.onModuleDestroy();

    await t.db.owner.query('DELETE FROM security_notifications');
    const people: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const user = await createUser(t, `parallel${String(i)}-${String(counter)}@example.test`);
      people.push(user.email);
      await t.db.owner.query(
        `INSERT INTO security_notifications (id, user_id, kind, device) VALUES ($1, $2, 'NEW_DEVICE', 'phone/safari')`,
        [uuidv7(), user.id],
      );
    }

    // A barrier: the first send waits until the other instance is sending too,
    // so both are provably at work at the same time (no timing involved).
    let inFlight = 0;
    let bothSending: () => void = () => undefined;
    const barrier = new Promise<void>((resolve) => {
      bothSending = resolve;
    });
    const send = t.emails.send.bind(t.emails);
    const spy = vi.spyOn(t.emails, 'send').mockImplementation(async (message) => {
      inFlight += 1;
      if (inFlight === 2) bothSending();
      await barrier;
      await send(message);
      inFlight -= 1;
    });
    try {
      t.emails.clear();
      const [byOne, byTwo] = await Promise.all([one.deliver(), two.deliver()]);
      expect(byOne + byTwo).toBe(20);
      expect(byOne).toBeGreaterThan(0);
      expect(byTwo).toBeGreaterThan(0);
      const mailed = t.emails.sent
        .filter((message) => message.kind === 'security_notice')
        .map((message) => message.to);
      expect(mailed).toHaveLength(20);
      expect(new Set(mailed).size).toBe(20);
      expect([...mailed].sort()).toEqual([...people].sort());
      // Every row sent once, on its first attempt.
      const rows = await t.db.owner.query<{ sent: boolean; attempts: number }>(
        'SELECT sent_at IS NOT NULL AS sent, attempts FROM security_notifications',
      );
      expect(rows.rows).toHaveLength(20);
      expect(rows.rows.every((row) => row.sent && row.attempts === 1)).toBe(true);
      // Nothing left for either.
      expect(await one.deliver()).toBe(0);
      expect(await two.deliver()).toBe(0);
    } finally {
      spy.mockRestore();
      app.onModuleInit();
      await pool.$disconnect();
    }
  });

  it('only after the commit: a rolled-back event never sends a mail', async () => {
    const service = t.app.get(SecurityNotices);
    const db = t.app.get(Db);
    await t.db.owner.query('DELETE FROM security_notifications');
    t.emails.clear();
    await expect(
      db.run({ userId: venue.owner.id }, async (tx) => {
        expect(
          await service.enqueue(
            tx,
            venue.owner.id,
            'PASSWORD_CHANGED',
            { userAgent: null },
            new Date(),
          ),
        ).toBe(true);
        // While the event's transaction is open, delivery does not see it.
        expect(await service.deliver()).toBe(0);
        throw new Error('the event fails after the notification was written');
      }),
    ).rejects.toThrow('the event fails');
    // Rolled back: nothing to send, ever.
    expect(await service.deliver()).toBe(0);
    await t.drain();
    expect(notices(venue.owner.email)).toEqual([]);
    const rows = await t.db.owner.query('SELECT 1 FROM security_notifications');
    expect(rows.rowCount).toBe(0);
  });

  it('a row holds only what the mail needs: no address, IP, token, password or user agent', async () => {
    const columns = await t.db.owner.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'security_notifications' ORDER BY ordinal_position`,
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      'id',
      'user_id',
      'kind',
      'device',
      'occurred_at',
      'claimed_at',
      'attempts',
      'sent_at',
    ]);
  });

  it('a request never waits for, nor fails with, the mail', async () => {
    t.emails.failNext = true;
    const { response } = await login((await secondOwner()).email, SAFARI_IPHONE, '203.0.113.31');
    expect(response.status).toBe(200);
  });
});

describe('the kind of device', () => {
  it.each([
    [CHROME_WINDOWS, 'computer/chrome', 'računalo, Chrome'],
    [FIREFOX_WINDOWS, 'computer/firefox', 'računalo, Firefox'],
    [SAFARI_IPHONE, 'phone/safari', 'mobitel, Safari'],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
      'computer/edge',
      'računalo, Edge',
    ],
    [
      'Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'tablet/chrome',
      'tablet, Chrome',
    ],
    [
      'Mozilla/5.0 (Linux; Android 14; SM-S921B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36',
      'phone/samsung',
      'mobitel, Samsung Internet',
    ],
    ['curl/8.5.0', 'other/other', 'nepoznat uređaj, nepoznat preglednik'],
    [null, 'other/other', 'nepoznat uređaj, nepoznat preglednik'],
  ])('%s', (userAgent, device, label) => {
    expect(deviceOf(userAgent)).toBe(device);
    expect(deviceLabel(device, 'hr')).toBe(label);
  });

  it('in English (A-216)', () => {
    expect(deviceLabel('computer/chrome', 'en')).toBe('computer, Chrome');
    expect(deviceLabel('other/other', 'en')).toBe('unknown device, unknown browser');
    expect(deviceLabel('toaster/constructor', 'en')).toBe('unknown device, unknown browser');
  });
});

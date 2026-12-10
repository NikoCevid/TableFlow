import { describe, expect, it } from 'vitest';
import { credentialsOf, provisionRoles, scramVerifier } from './provision.ts';

/** The whole of it runs against Supabase's own image in infrastructure/rehearsal (A-217). */

const LONG = 'a'.repeat(32);

describe('scramVerifier()', () => {
  it('is what PostgreSQL itself stores (RFC 7677 test vector)', () => {
    // ServerKey of the vector: it yields the published ServerSignature.
    expect(scramVerifier('pencil', Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64'))).toBe(
      'SCRAM-SHA-256$4096:W22ZaJ0SNY7soEsUEjb6gQ==$' +
        'WG5d8oPm3OtcPnkdi4Uo7BkeZkBFzpcXkuLmtbsT4qY=:wfPLwcE6nTWhTAmQ7tl2KeoiWGPlZqQxSrmfPwDl2dU=',
    );
  });

  it('has a new salt each time, never the password, and nothing that ends an SQL literal', () => {
    const first = scramVerifier(LONG);
    expect(first).not.toBe(scramVerifier(LONG));
    expect(first).not.toContain(LONG);
    expect(first).toMatch(/^[A-Za-z0-9+/=$:-]+$/);
    expect(() => scramVerifier('lozinka š')).toThrow('printable ASCII');
  });
});

describe('credentialsOf()', () => {
  it('reads the database role out of a pooler user name', () => {
    expect(
      credentialsOf(
        `postgresql://tableflow_app.abcdefghijklmnopqrst:${LONG}@pooler.example:6543/postgres`,
        'tableflow_app',
      ),
    ).toEqual({ role: 'tableflow_app', password: LONG });
  });

  it('refuses another role and a short password, without repeating either', () => {
    expect(() =>
      credentialsOf(`postgresql://postgres:${LONG}@db.example/postgres`, 'tableflow_app'),
    ).toThrow('must log in as tableflow_app');
    expect(() =>
      credentialsOf('postgresql://tableflow_app:hunter2@db.example/postgres', 'tableflow_app'),
    ).toThrow(/^(?!.*hunter2).*at least 24/);
  });
});

describe('provisionRoles()', () => {
  const credentials = [
    { role: 'tableflow', password: `owner-${LONG}` },
    { role: 'tableflow_app', password: `app-${LONG}` },
    { role: 'tableflow_worker', password: `worker-${LONG}` },
  ] as const;

  it('needs three different passwords before it touches anything', async () => {
    const untouched = { query: () => Promise.reject(new Error('touched')) } as never;
    await expect(provisionRoles(untouched, credentials.slice(0, 2))).rejects.toThrow(
      'no password for tableflow_worker',
    );
    await expect(
      provisionRoles(
        untouched,
        credentials.map((entry) => ({ ...entry, password: LONG })),
      ),
    ).rejects.toThrow('three different passwords');
  });

  it('refuses a role that could bypass row level security', async () => {
    const statements: string[] = [];
    const admin = {
      query: (sql: string) => {
        statements.push(sql);
        return Promise.resolve({
          rows: [{ rolname: 'tableflow_app', rolsuper: false, rolbypassrls: true }],
        });
      },
    } as never;
    await expect(provisionRoles(admin, credentials)).rejects.toThrow(
      'role tableflow_app has SUPERUSER or BYPASSRLS',
    );
    expect(statements).toHaveLength(1);
  });
});

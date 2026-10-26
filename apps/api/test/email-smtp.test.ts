import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import type { SmtpSettings } from '@tableflow/config';
import { SMTPServer, type SMTPServerOptions } from 'smtp-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SmtpEmailProvider } from '../src/infra/email/smtp-email-provider.ts';
import { createLogger } from '../src/infra/logging/logger.ts';

/**
 * The SMTP adapter (phase 13, A-170) against a real SMTP server in process
 * (smtp-server, with a certificate from a throwaway CA made by openssl):
 * encrypted and verified only, authenticated, retried on temporary failures,
 * and nothing secret in its logs or errors.
 */

const PASSWORD = 'smtp-Password-That-Must-Not-Leak';
const TOKEN_LINK = 'https://app.tableflow.example/reset-password#token=SECRET_TOKEN_VALUE';

let dir = '';
let ca = '';
let key = '';
let cert = '';
let untrustedCa = '';

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'tableflow-smtp-'));
  const run = (args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  run([
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    'ca.key',
    '-out',
    'ca.pem',
    '-days',
    '1',
    '-subj',
    '/CN=Test CA',
  ]);
  run([
    'req',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    'server.key',
    '-out',
    'server.csr',
    '-subj',
    '/CN=localhost',
  ]);
  writeFileSync(join(dir, 'ext.cnf'), 'subjectAltName=DNS:localhost\n');
  run([
    'x509',
    '-req',
    '-in',
    'server.csr',
    '-CA',
    'ca.pem',
    '-CAkey',
    'ca.key',
    '-CAcreateserial',
    '-out',
    'server.pem',
    '-days',
    '1',
    '-extfile',
    'ext.cnf',
  ]);
  run([
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    'other.key',
    '-out',
    'other.pem',
    '-days',
    '1',
    '-subj',
    '/CN=Other CA',
  ]);
  ca = readFileSync(join(dir, 'ca.pem'), 'utf8');
  key = readFileSync(join(dir, 'server.key'), 'utf8');
  cert = readFileSync(join(dir, 'server.pem'), 'utf8');
  untrustedCa = readFileSync(join(dir, 'other.pem'), 'utf8');
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Received {
  readonly from: string;
  readonly to: string[];
  readonly raw: string;
}

interface FakeServer {
  readonly port: number;
  readonly received: Received[];
  /** Replies for the next DATA commands, in order (then: accept). */
  readonly replies: (number | undefined)[];
  close(): Promise<void>;
}

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => {
        resolve(port);
      });
    });
  });
}

async function startServer(options: Partial<SMTPServerOptions> = {}): Promise<FakeServer> {
  const received: Received[] = [];
  const replies: (number | undefined)[] = [];
  const server = new SMTPServer({
    key,
    cert,
    authMethods: ['PLAIN', 'LOGIN'],
    logger: false,
    onAuth(auth, _session, callback) {
      if (auth.username === 'tableflow' && auth.password === PASSWORD) {
        callback(null, { user: 'tableflow' });
      } else {
        callback(new Error('Invalid username or password'));
      }
    },
    onData(stream, session, callback) {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => {
        const reply = replies.shift();
        if (reply !== undefined) {
          const error = new Error(
            reply >= 500 ? 'Mailbox for victim@example.test rejected' : 'Try later',
          );
          (error as Error & { responseCode: number }).responseCode = reply;
          callback(error);
          return;
        }
        received.push({
          from: session.envelope.mailFrom === false ? '' : session.envelope.mailFrom.address,
          to: session.envelope.rcptTo.map((rcpt) => rcpt.address),
          raw: Buffer.concat(chunks).toString('utf8'),
        });
        callback();
      });
    },
    ...options,
  });
  const port = await freePort();
  await new Promise<void>((resolve) => {
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    port,
    received,
    replies,
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

function capturedLogger() {
  const lines: string[] = [];
  const logger = createLogger(
    'debug',
    new Writable({
      write(chunk: Buffer, _encoding, callback) {
        lines.push(chunk.toString());
        callback();
      },
    }),
  );
  return { logger, lines };
}

const settings = (port: number, tls: SmtpSettings['tls'] = 'starttls'): SmtpSettings => ({
  host: 'localhost',
  port,
  tls,
  user: 'tableflow',
  password: PASSWORD,
  from: 'TableFlow <no-reply@tableflow.example>',
});

const message = {
  to: 'owner@kafic.example',
  subject: 'TableFlow: promjena lozinke',
  text: `Otvorite poveznicu:\n${TOKEN_LINK}\n`,
  kind: 'password_reset' as const,
};

describe('SmtpEmailProvider', () => {
  it('delivers over STARTTLS, authenticated, with the sender, the kind header and the text', async () => {
    const server = await startServer();
    const { logger, lines } = capturedLogger();
    const provider = new SmtpEmailProvider(settings(server.port), logger, { ca });
    try {
      await provider.send(message);
      expect(server.received).toHaveLength(1);
      const mail = server.received[0];
      expect(mail?.from).toBe('no-reply@tableflow.example');
      expect(mail?.to).toEqual(['owner@kafic.example']);
      expect(mail?.raw.toLowerCase()).toContain('x-tableflow-kind: password_reset');
      expect(mail?.raw).toContain('Subject: TableFlow: promjena lozinke');
      expect(mail?.raw.replace(/=\r\n/g, '')).toContain('SECRET_TOKEN_VALUE');
      // Nothing it logged carries the link, the address or the password.
      const log = lines.join('');
      expect(log).not.toContain('SECRET_TOKEN_VALUE');
      expect(log).not.toContain('owner@kafic.example');
      expect(log).not.toContain(PASSWORD);
    } finally {
      provider.close();
      await server.close();
    }
  });

  it('also over TLS from the first byte (port 465 style)', async () => {
    const server = await startServer({ secure: true });
    const provider = new SmtpEmailProvider(
      settings(server.port, 'implicit'),
      capturedLogger().logger,
      {
        ca,
      },
    );
    try {
      await provider.send(message);
      expect(server.received).toHaveLength(1);
    } finally {
      provider.close();
      await server.close();
    }
  });

  it('refuses a server that does not offer STARTTLS: no mail in clear text', async () => {
    const server = await startServer({ disabledCommands: ['STARTTLS'], allowInsecureAuth: true });
    const provider = new SmtpEmailProvider(settings(server.port), capturedLogger().logger, {
      ca,
      retryDelaysMs: [],
    });
    try {
      await expect(provider.send(message)).rejects.toThrow('email (password_reset) not delivered');
      expect(server.received).toHaveLength(0);
    } finally {
      provider.close();
      await server.close();
    }
  });

  it('refuses a certificate it cannot verify', async () => {
    const server = await startServer();
    const provider = new SmtpEmailProvider(settings(server.port), capturedLogger().logger, {
      ca: untrustedCa,
      retryDelaysMs: [],
    });
    try {
      await expect(provider.send(message)).rejects.toThrow('not delivered');
      expect(server.received).toHaveLength(0);
    } finally {
      provider.close();
      await server.close();
    }
  });

  it('retries a temporary failure (4xx) and then delivers', async () => {
    const server = await startServer();
    server.replies.push(451, 421);
    const { logger, lines } = capturedLogger();
    const provider = new SmtpEmailProvider(settings(server.port), logger, {
      ca,
      retryDelaysMs: [10, 10],
    });
    try {
      await provider.send(message);
      expect(server.received).toHaveLength(1);
      expect(lines.filter((line) => line.includes('retrying'))).toHaveLength(2);
      expect(lines.join('')).toContain('"smtpReply":451');
    } finally {
      provider.close();
      await server.close();
    }
  });

  it('does not retry a permanent rejection (5xx); the error and the log quote nothing of it', async () => {
    const server = await startServer();
    server.replies.push(550);
    const { logger, lines } = capturedLogger();
    const provider = new SmtpEmailProvider(settings(server.port), logger, {
      ca,
      retryDelaysMs: [10, 10],
    });
    try {
      const error = (await provider.send(message).catch((caught: unknown) => caught)) as Error;
      expect(error.message).toBe('email (password_reset) not delivered');
      expect(error.cause).toBeUndefined();
      expect(server.replies).toHaveLength(0);
      expect(server.received).toHaveLength(0);
      const log = lines.join('');
      expect(log).toContain('"smtpReply":550');
      expect(log).not.toContain('victim@example.test');
      expect(lines.filter((line) => line.includes('retrying'))).toHaveLength(0);
    } finally {
      provider.close();
      await server.close();
    }
  });

  it('wrong credentials are not delivered and the password is not in the error', async () => {
    const server = await startServer();
    const provider = new SmtpEmailProvider(
      { ...settings(server.port), password: 'wrong-but-also-secret' },
      capturedLogger().logger,
      { ca, retryDelaysMs: [] },
    );
    try {
      const error = (await provider.send(message).catch((caught: unknown) => caught)) as Error;
      expect(error.message).not.toContain('wrong-but-also-secret');
      expect(server.received).toHaveLength(0);
    } finally {
      provider.close();
      await server.close();
    }
  });
});

import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from '../../src/infra/logging/logger.ts';
import { SmtpEmailProvider } from '../../src/infra/email/smtp-email-provider.ts';
import { S3StorageProvider } from '../../src/infra/storage/s3-storage-provider.ts';
import { ObjectTooLargeError, pendingUploadKey } from '../../src/infra/storage/storage-provider.ts';

/**
 * The storage and mail adapters against real servers of ours (A-217), where
 * the other tests use fakes. Skipped unless asked for:
 *
 *   docker compose up -d mailpit minio
 *   TEST_S3_ENDPOINT=http://127.0.0.1:9000 TEST_MAILPIT=127.0.0.1 \
 *     pnpm vitest run apps/api/test/unit/local-services.test.ts
 *
 * Both speak the real protocols: MinIO checks signatures, sizes and types.
 */
const S3 = process.env.TEST_S3_ENDPOINT;
const MAILPIT = process.env.TEST_MAILPIT;

const VENUE = '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b07';
const ASSET = '0199c2f4-7a10-7c3e-9b1d-2f6a4c8e1b08';

describe.skipIf(S3 === undefined)('S3StorageProvider against MinIO', () => {
  const config = {
    bucket: 'tableflow',
    region: 'eu-central-1',
    endpoint: S3 ?? '',
    forcePathStyle: true,
    accessKeyId: 'tableflow-dev',
    secretAccessKey: 'tableflow-dev-secret',
  };
  const storage = new S3StorageProvider(config);
  const key = `venues/${VENUE}/media/${ASSET}.webp`;
  const body = Buffer.from('a picture');

  it('puts, gets and deletes; the bucket is private', async () => {
    await storage.put(key, body, { contentType: 'image/webp' });
    expect(await storage.get(key)).toEqual({ body, contentType: 'image/webp' });
    await expect(storage.get(key, { maxBytes: 3 })).rejects.toBeInstanceOf(ObjectTooLargeError);
    expect((await fetch(`${S3 ?? ''}/tableflow/${key}`)).status).toBe(403);
    await storage.delete(key);
    await storage.delete(key);
    expect(await storage.get(key)).toBeUndefined();
  });

  it('a pre-signed upload takes exactly the announced type and size', async () => {
    const upload = pendingUploadKey(VENUE, ASSET);
    const target = await storage.createUploadUrl(upload, {
      contentType: 'image/png',
      contentLength: body.length,
      expiresInSeconds: 60,
    });
    const put = (bytes: Buffer, headers = target?.headers ?? {}) =>
      fetch(target?.url ?? '', { method: 'PUT', headers, body: new Uint8Array(bytes) });
    expect((await put(Buffer.from('a much longer picture'))).status).toBe(403);
    expect((await put(body, { 'content-type': 'text/html' })).status).toBe(403);
    expect((await put(body)).status).toBe(200);
    expect((await storage.get(upload))?.contentType).toBe('image/png');
    await storage.delete(upload);
  });

  it('a wrong key fails without naming the secret', async () => {
    const wrong = new S3StorageProvider({ ...config, secretAccessKey: 'wrong-secret-value' });
    const error: unknown = await wrong.get(key).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(JSON.stringify(error) + String(error)).not.toContain('wrong-secret-value');
  });
});

describe.skipIf(MAILPIT === undefined)('SmtpEmailProvider against Mailpit', () => {
  it('delivers without TLS and without an account, as development is set up', async () => {
    const host = MAILPIT ?? '';
    const logger = createLogger(
      'silent',
      new Writable({
        write(_chunk, _encoding, done) {
          done();
        },
      }),
    );
    const provider = new SmtpEmailProvider(
      {
        host,
        port: 1025,
        tls: 'none',
        user: '',
        password: '',
        from: 'TableFlow <no-reply@tableflow.example>',
      },
      logger,
    );
    const subject = `Lozinka čćžšđ ${String(Date.now())}`;
    await provider.send({
      to: 'owner@kafic.example',
      subject,
      text: 'Poveznica: https://app.tableflow.example/reset-password#token=abc\n',
      kind: 'password_reset',
    });
    provider.close();
    const list = (await (await fetch(`http://${host}:8025/api/v1/messages`)).json()) as {
      messages: { Subject: string; To: { Address: string }[] }[];
    };
    const mail = list.messages.find((entry) => entry.Subject === subject);
    expect(mail?.To[0]?.Address).toBe('owner@kafic.example');
  });
});

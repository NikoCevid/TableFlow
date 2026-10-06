import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { crc32 } from 'node:zlib';

export interface FakeS3Request {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: IncomingMessage['headers'];
}

export interface FakeS3 {
  readonly endpoint: string;
  readonly bucket: string;
  readonly objects: Map<string, { body: Buffer; contentType: string }>;
  /** Every request the server received, in order. */
  readonly requests: FakeS3Request[];
  /** When > 0, the next N requests are answered 500 (and the counter decreases). */
  failNext: number;
  /** When set, objects are sent without a Content-Length (chunked), as some stores and proxies do. */
  omitContentLength: boolean;
  close(): Promise<void>;
}

const xmlError = (code: string, message: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`;

/**
 * A minimal in-process S3: path-style PUT / GET / DELETE of objects in one
 * bucket. It exists so that the REAL AWS SDK client and presigner run against
 * an HTTP server in tests.
 *
 * It checks what a client must get right (bucket, key, an AWS4 signature being
 * present, signed headers of presigned uploads, the declared length, a
 * checksum matching the body when one is sent) but it does NOT verify
 * signatures. It proves the adapter speaks the protocol; it is
 * not evidence about any particular storage service.
 */
export async function startFakeS3(bucket = 'tableflow-test'): Promise<FakeS3> {
  const objects = new Map<string, { body: Buffer; contentType: string }>();
  const requests: FakeS3Request[] = [];
  const state = { failNext: 0, omitContentLength: false };

  const handle = (req: IncomingMessage, res: ServerResponse, body: Buffer): void => {
    const url = new URL(req.url ?? '/', 'http://fake-s3.local');
    const method = req.method ?? 'GET';
    requests.push({ method, path: url.pathname, query: url.searchParams, headers: req.headers });

    const send = (
      status: number,
      payload: Buffer | string = '',
      headers: Record<string, string> = {},
    ) => {
      const buffer = typeof payload === 'string' ? Buffer.from(payload) : payload;
      res.writeHead(status, {
        'content-length': String(buffer.length),
        ...(typeof payload === 'string' && payload !== ''
          ? { 'content-type': 'application/xml' }
          : {}),
        ...headers,
      });
      res.end(buffer);
    };

    if (state.failNext > 0) {
      state.failNext -= 1;
      send(500, xmlError('InternalError', 'simulated failure'));
      return;
    }

    const prefix = `/${bucket}/`;
    if (!url.pathname.startsWith(prefix)) {
      send(404, xmlError('NoSuchBucket', 'no such bucket'));
      return;
    }
    const key = decodeURIComponent(url.pathname.slice(prefix.length));

    const presigned = url.searchParams.has('X-Amz-Signature');
    const authorised = presigned
      ? url.searchParams.get('X-Amz-Algorithm') === 'AWS4-HMAC-SHA256'
      : (req.headers.authorization ?? '').startsWith('AWS4-HMAC-SHA256 Credential=');
    if (!authorised) {
      send(403, xmlError('AccessDenied', 'request is not signed'));
      return;
    }

    if (method === 'PUT') {
      if (presigned) {
        // What a real store enforces through the signature: the signed headers
        // must be sent, with the values they were signed for.
        const signed = (url.searchParams.get('X-Amz-SignedHeaders') ?? '').split(';');
        for (const header of signed) {
          if (header !== 'host' && req.headers[header] === undefined) {
            send(403, xmlError('SignatureDoesNotMatch', `missing signed header ${header}`));
            return;
          }
        }
      }
      if (Number(req.headers['content-length']) !== body.length) {
        send(400, xmlError('IncompleteBody', 'length mismatch'));
        return;
      }
      // A checksum carried by the request (header or pre-signed query) must be
      // the checksum of the body that arrived, as real stores require.
      const checksum =
        url.searchParams.get('x-amz-checksum-crc32') ?? req.headers['x-amz-checksum-crc32'];
      if (typeof checksum === 'string') {
        const actual = Buffer.alloc(4);
        actual.writeUInt32BE(crc32(body));
        if (checksum !== actual.toString('base64')) {
          send(400, xmlError('BadDigest', 'the checksum does not match the body'));
          return;
        }
      }
      objects.set(key, {
        body,
        contentType: req.headers['content-type'] ?? 'binary/octet-stream',
      });
      send(200, '', { etag: '"fake"' });
      return;
    }
    if (method === 'GET' || method === 'HEAD') {
      const object = objects.get(key);
      if (object === undefined) {
        send(404, xmlError('NoSuchKey', 'The specified key does not exist.'));
        return;
      }
      if (state.omitContentLength && method === 'GET') {
        res.writeHead(200, { 'content-type': object.contentType });
        // Several chunks, so a bounded reader has to count as it goes.
        for (let offset = 0; offset < object.body.length; offset += 1024) {
          res.write(object.body.subarray(offset, offset + 1024));
        }
        res.end();
        return;
      }
      send(200, method === 'HEAD' ? Buffer.alloc(0) : object.body, {
        'content-type': object.contentType,
        ...(method === 'HEAD' ? { 'content-length': String(object.body.length) } : {}),
      });
      return;
    }
    if (method === 'DELETE') {
      objects.delete(key);
      send(204);
      return;
    }
    send(405, xmlError('MethodNotAllowed', 'unsupported'));
  };

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      handle(req, res, Buffer.concat(chunks));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    endpoint: `http://127.0.0.1:${String(port)}`,
    bucket,
    objects,
    requests,
    get failNext() {
      return state.failNext;
    },
    set failNext(value: number) {
      state.failNext = value;
    },
    get omitContentLength() {
      return state.omitContentLength;
    },
    set omitContentLength(value: boolean) {
      state.omitContentLength = value;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => {
          if (error === undefined) resolve();
          else reject(error);
        });
      }),
  };
}

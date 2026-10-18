/**
 * Where the browser reaches the API. Inlined at build time
 * (NEXT_PUBLIC_API_ORIGIN): an origin only, no path, https outside local
 * development. The web app and the API must be on the SAME SITE (for example
 * app.example.hr and api.example.hr), because the session cookie is
 * SameSite=Lax and belongs to the API.
 */
export function parseApiOrigin(value: string | undefined): string {
  if (value === undefined || value.trim() === '') {
    throw new Error('NEXT_PUBLIC_API_ORIGIN is not set');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('NEXT_PUBLIC_API_ORIGIN is not a URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('NEXT_PUBLIC_API_ORIGIN must be http(s)');
  }
  if (url.origin !== value.replace(/\/$/, '')) {
    throw new Error('NEXT_PUBLIC_API_ORIGIN must be an origin (no path, query or credentials)');
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol === 'http:' && !local) {
    throw new Error('NEXT_PUBLIC_API_ORIGIN must use https outside localhost');
  }
  return url.origin;
}

/**
 * Where the browser uploads images when the API hands out pre-signed storage
 * URLs (STORAGE_PROVIDER=s3): the origin of those URLs, allowed in the CSP's
 * connect-src. Optional (undefined: uploads go through the API). Same rules as
 * the API origin: an origin only, https outside localhost.
 */
export function parseStorageUploadOrigin(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  try {
    return parseApiOrigin(value);
  } catch (error) {
    throw new Error(
      (error as Error).message.replace(
        'NEXT_PUBLIC_API_ORIGIN',
        'NEXT_PUBLIC_STORAGE_UPLOAD_ORIGIN',
      ),
      { cause: error },
    );
  }
}

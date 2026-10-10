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

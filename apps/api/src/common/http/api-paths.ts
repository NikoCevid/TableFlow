/** Every route lives under this prefix (no leading slash: the form Nest wants). */
export const API_PREFIX = 'api/v1';

/**
 * Paths the API hands to clients (image locations, upload targets). They are
 * relative to the API origin: the client already knows where the API is, and
 * the API never builds an absolute URL from a request's Host header.
 */
export function apiPath(path: string): string {
  return `/${API_PREFIX}${path}`;
}

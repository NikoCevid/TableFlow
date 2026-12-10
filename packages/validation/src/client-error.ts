import { z } from 'zod';

/**
 * An error a browser reports (A-217). It is written by whoever sends it, so
 * every part is bounded here and scrubbed again by the error reporter. There
 * is no room for a user, an address or a page's real URL.
 */
export const clientErrorSchema = z.strictObject({
  name: z.string().regex(/^[A-Za-z]{1,60}$/, 'invalid_name'),
  message: z.string().max(1000),
  stack: z.string().max(8000).optional(),
  /** The page's PATTERN: words and placeholders, e.g. `/t/[token]`. */
  page: z.string().regex(/^(?:\/(?:\[(?:id|token)\]|[a-z][a-z-]{0,30})){0,8}\/?$/, 'invalid_page'),
});
export type ClientErrorInput = z.infer<typeof clientErrorSchema>;

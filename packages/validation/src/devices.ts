import { DEVICE_NAME_MAX } from '@tableflow/shared';
import { z } from 'zod';
import { singleLineText, uuidSchema } from './primitives.ts';

/**
 * The device account (A-205 phase 2e): pairing a kitchen tablet, the tablet
 * consuming its link, and what the API answers about devices. A pairing
 * token is never part of a URL path or query: it travels behind `#` to the
 * tablet's page, which posts it here.
 */

/** POST /venues/:venueId/devices/pairings: a name ("Kuhinja 1"); the station is the kitchen. */
export const createDevicePairingSchema = z
  .object({ name: singleLineText(1, DEVICE_NAME_MAX) })
  .strict();

/** POST /devices/pair: the link's token, as the tablet read it from `#token=`. */
export const pairDeviceSchema = z
  .object({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'invalid_token') })
  .strict();

const isoDateTime = z.iso.datetime();

export const deviceViewSchema = z
  .object({
    id: uuidSchema,
    name: z.string(),
    station: z.enum(['BAR', 'KITCHEN']),
    createdAt: isoDateTime,
    createdBy: z.object({ id: uuidSchema, name: z.string() }).strict().nullable(),
    pairedAt: isoDateTime.nullable(),
    lastSeenAt: isoDateTime.nullable(),
  })
  .strict();

export const deviceListSchema = z.object({ items: z.array(deviceViewSchema) }).strict();

/** Shown ONCE: the link to open on the tablet (as text and as a QR code). */
export const devicePairingViewSchema = z
  .object({ device: deviceViewSchema, url: z.string(), expiresAt: isoDateTime })
  .strict();

/** The tablet about itself: its venue and station come from its session. */
export const deviceMeSchema = z
  .object({
    deviceId: uuidSchema,
    name: z.string(),
    station: z.enum(['BAR', 'KITCHEN']),
    venueId: uuidSchema,
    venueName: z.string(),
    venueTimezone: z.string(),
  })
  .strict();

export type CreateDevicePairingInput = z.infer<typeof createDevicePairingSchema>;
export type PairDeviceInput = z.infer<typeof pairDeviceSchema>;

/** POST /venues/:venueId/kitchen/orders/:orderId/transitions: the kitchen's two steps only. */
export const kitchenTransitionSchema = z
  .object({ to: z.enum(['IN_PREPARATION', 'READY'], { error: 'invalid_status' }) })
  .strict();

export type KitchenTransitionInput = z.infer<typeof kitchenTransitionSchema>;

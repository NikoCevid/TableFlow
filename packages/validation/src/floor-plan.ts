import { FLOOR_PLAN_STATES } from '@tableflow/types';
import { z } from 'zod';
import { singleLineText, typeError, uuidSchema } from './primitives.ts';

/**
 * The floor plan document (A-183). One logical unit is one centimetre of the
 * room. 400 elements of realistic size stay below the API's 100 KB body limit.
 */
export const FLOOR_PLAN_LIMITS = {
  name: { min: 1, max: 80 },
  sortOrder: { min: 0, max: 10_000 },
  plansPerVenue: 20,
  elements: 400,
  canvas: { min: 100, max: 20_000 },
  size: { min: 10, max: 20_000 },
  label: { min: 1, max: 60 },
} as const;

/** What a new floor plan starts from: 12 m by 8 m, a café's room, empty. */
export const EMPTY_FLOOR_PLAN_DOCUMENT = {
  schemaVersion: 1,
  width: 1200,
  height: 800,
  elements: [],
} as const;

export const FLOOR_PLAN_TABLE_SHAPES = ['round', 'square', 'rectangle'] as const;
export const FLOOR_PLAN_ZONE_MATERIALS = ['wood', 'tile', 'terrace', 'carpet'] as const;
/** Elements with nothing but a position and a size. */
export const FLOOR_PLAN_PLAIN_ELEMENTS = [
  'wall',
  'door',
  'window',
  'bar',
  'bar_stool',
  'wc',
  'kitchen',
  'plant',
  'pillar',
] as const;

const integer = (min: number, max: number) =>
  z
    .number(typeError('must_be_integer'))
    .int('must_be_integer')
    .min(min, 'too_small')
    .max(max, 'too_large');

const base = {
  id: uuidSchema,
  x: integer(0, FLOOR_PLAN_LIMITS.canvas.max),
  y: integer(0, FLOOR_PLAN_LIMITS.canvas.max),
  w: integer(FLOOR_PLAN_LIMITS.size.min, FLOOR_PLAN_LIMITS.size.max),
  h: integer(FLOOR_PLAN_LIMITS.size.min, FLOOR_PLAN_LIMITS.size.max),
  /** Degrees, clockwise. */
  rotation: integer(0, 359),
};

const tableElement = z
  .object({
    ...base,
    type: z.literal('table'),
    shape: z.enum(FLOOR_PLAN_TABLE_SHAPES),
    /** A real row of `tables` of this venue (checked by the API, FK in the database). */
    tableId: uuidSchema,
  })
  .strict()
  .refine((table) => table.shape === 'rectangle' || table.w === table.h, {
    path: ['h'],
    message: 'must_be_as_wide_as_high',
  });

const zoneElement = z
  .object({ ...base, type: z.literal('zone'), material: z.enum(FLOOR_PLAN_ZONE_MATERIALS) })
  .strict();

const plainElement = z.object({ ...base, type: z.enum(FLOOR_PLAN_PLAIN_ELEMENTS) }).strict();

const labelElement = z
  .object({
    ...base,
    type: z.literal('label'),
    /** Plain text: shown as text, and markup is refused rather than escaped. */
    text: singleLineText(FLOOR_PLAN_LIMITS.label.min, FLOOR_PLAN_LIMITS.label.max).refine(
      (text) => !/[<>]/.test(text),
      'no_markup',
    ),
  })
  .strict();

export const floorPlanElementSchema = z.union([
  tableElement,
  zoneElement,
  plainElement,
  labelElement,
]);

export const floorPlanDocumentSchema = z
  .object({
    schemaVersion: z.literal(1),
    width: integer(FLOOR_PLAN_LIMITS.canvas.min, FLOOR_PLAN_LIMITS.canvas.max),
    height: integer(FLOOR_PLAN_LIMITS.canvas.min, FLOOR_PLAN_LIMITS.canvas.max),
    /** Drawn in this order: the last one is on top. */
    elements: z.array(floorPlanElementSchema).max(FLOOR_PLAN_LIMITS.elements, 'too_many_elements'),
  })
  .strict()
  .superRefine((document, context) => {
    const ids = new Set<string>();
    const tableIds = new Set<string>();
    document.elements.forEach((element, index) => {
      const issue = (path: string, message: string) => {
        context.addIssue({ code: 'custom', path: ['elements', index, path], message });
      };
      if (ids.has(element.id)) issue('id', 'duplicate');
      ids.add(element.id);
      if (element.x + element.w > document.width) issue('x', 'outside_the_plan');
      if (element.y + element.h > document.height) issue('y', 'outside_the_plan');
      if (element.type === 'table') {
        if (tableIds.has(element.tableId)) issue('tableId', 'duplicate');
        tableIds.add(element.tableId);
      }
    });
  });

const planName = singleLineText(FLOOR_PLAN_LIMITS.name.min, FLOOR_PLAN_LIMITS.name.max);
const sortOrder = integer(FLOOR_PLAN_LIMITS.sortOrder.min, FLOOR_PLAN_LIMITS.sortOrder.max);

export const createFloorPlanSchema = z
  .object({ name: planName, sortOrder: sortOrder.optional() })
  .strict();

export const updateFloorPlanSchema = z
  .object({ name: planName, sortOrder })
  .partial()
  .strict()
  .refine(
    (value) => (Object.values(value) as unknown[]).some((entry) => entry !== undefined),
    'nothing_to_update',
  );

// ---- Responses --------------------------------------------------------------

const isoDateTime = z.iso.datetime();

/** A floor plan as the list shows it, without its documents. */
export const floorPlanSummarySchema = z
  .object({
    id: uuidSchema,
    name: z.string(),
    sortOrder: z.number().int(),
    state: z.enum(FLOOR_PLAN_STATES),
    publishedNumber: z.number().int().nullable(),
    hasDraft: z.boolean(),
    version: z.number().int(),
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
  })
  .strict();

export const floorPlanDetailSchema = floorPlanSummarySchema
  .extend({
    draft: floorPlanDocumentSchema.nullable(),
    published: floorPlanDocumentSchema.nullable(),
  })
  .strict();

/** Unlock, publish, discard. `changed: false`: it was already so, nothing happened. */
export const floorPlanChangeSchema = z
  .object({ changed: z.boolean(), plan: floorPlanDetailSchema })
  .strict();

/** Saving a draft answers only what the editor needs: it sent the document itself. */
export const floorPlanDraftSavedSchema = z
  .object({ changed: z.boolean(), version: z.number().int() })
  .strict();

/** The tables staff need next to the published plans (live, not from the document). */
export const floorPlanTableSchema = z
  .object({
    id: uuidSchema,
    number: z.string(),
    name: z.string().nullable(),
    capacity: z.number().int().nullable(),
  })
  .strict();

/**
 * A table as the board shows it beside the plan (A-212 B): whether ordering is
 * on, and its version for pausing or resuming it (If-Match).
 */
export const publishedTableSchema = floorPlanTableSchema
  .extend({ orderingEnabled: z.boolean(), version: z.number().int() })
  .strict();

/** What staff see: the published plans only, never a draft. */
export const publishedFloorPlansSchema = z
  .object({
    plans: z.array(
      z
        .object({
          id: uuidSchema,
          name: z.string(),
          sortOrder: z.number().int(),
          publishedNumber: z.number().int(),
          document: floorPlanDocumentSchema,
        })
        .strict(),
    ),
    tables: z.array(publishedTableSchema),
  })
  .strict();

export type FloorPlanDocument = z.infer<typeof floorPlanDocumentSchema>;
export type FloorPlanElement = z.infer<typeof floorPlanElementSchema>;
export type CreateFloorPlanInput = z.infer<typeof createFloorPlanSchema>;
export type UpdateFloorPlanInput = z.infer<typeof updateFloorPlanSchema>;

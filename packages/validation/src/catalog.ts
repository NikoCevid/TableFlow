import { IMAGE_UPLOAD, MENU_TEXT_LIMITS, SORT_ORDER_LIMITS } from '@tableflow/shared';
import { MEDIA_STATUSES, STATIONS, SUPPORTED_LOCALES } from '@tableflow/types';
import { z } from 'zod';
import { i18nTextSchema, singleLineText, typeError, uuidSchema } from './primitives.ts';

/**
 * The platform's product catalogue (A-194): request bodies and answers. Only a
 * platform administrator reaches these routes. Names are plain text, encoded
 * when displayed.
 */

const name = i18nTextSchema(MENU_TEXT_LIMITS.name);
const description = i18nTextSchema(MENU_TEXT_LIMITS.description, true);
const sortOrder = z
  .number(typeError('must_be_integer'))
  .int('must_be_integer')
  .min(SORT_ORDER_LIMITS.min, 'too_small')
  .max(SORT_ORDER_LIMITS.max, 'too_large');
const hasAnyField = (value: Record<string, unknown>) =>
  Object.values(value).some((entry) => entry !== undefined);

/** Who may use a picture, and on what grounds (own photograph, a written licence…). */
export const rightsNoteSchema = singleLineText(3, 500);

// ---- requests -------------------------------------------------------------------

/** A create names its own id: the same id and body again is the same row (A-194). */
/** The station suggested to a venue that imports the category (A-205 phase 2c). */
const station = z.enum(STATIONS, { error: 'invalid_station' });

export const createCatalogCategorySchema = z
  .object({ id: uuidSchema, name, sortOrder: sortOrder.optional(), station: station.optional() })
  .strict();

export const updateCatalogCategorySchema = z
  .object({ name, sortOrder, station })
  .partial()
  .strict()
  .refine(hasAnyField, 'nothing_to_update');

export const createCatalogItemSchema = z
  .object({
    id: uuidSchema,
    categoryId: uuidSchema,
    name,
    description: description.nullable().optional(),
    /** A READY catalogue image, or null for none. */
    imageId: uuidSchema.nullable().optional(),
  })
  .strict();

export const updateCatalogItemSchema = z
  .object({
    categoryId: uuidSchema,
    name,
    description: description.nullable(),
    imageId: uuidSchema.nullable(),
  })
  .partial()
  .strict()
  .refine(hasAnyField, 'nothing_to_update');

/** Announces a picture upload; the right to use it is given now, not later. */
export const createCatalogImageSchema = z
  .object({
    contentType: z.enum(IMAGE_UPLOAD.contentTypes, { error: 'unsupported_image_type' }),
    sizeBytes: z
      .number(typeError('must_be_integer'))
      .int('must_be_integer')
      .min(1, 'too_small')
      .max(IMAGE_UPLOAD.maxBytes, 'too_large'),
    rightsNote: rightsNoteSchema,
  })
  .strict();

/** At most this many items in one import into a venue (A-194). */
export const CATALOG_IMPORT_MAX_ITEMS = 50;

export const catalogImportSchema = z
  .object({
    items: z
      .array(
        z
          .object({
            catalogItemId: uuidSchema,
            /** Add it again although the venue already has a product made from it. */
            allowDuplicate: z.boolean(typeError('must_be_boolean')).optional(),
          })
          .strict(),
      )
      .min(1, 'too_small')
      .max(CATALOG_IMPORT_MAX_ITEMS, 'too_many')
      .refine(
        (items) => new Set(items.map((entry) => entry.catalogItemId)).size === items.length,
        'duplicate_ids',
      ),
  })
  .strict();

export type CreateCatalogCategoryInput = z.infer<typeof createCatalogCategorySchema>;
export type UpdateCatalogCategoryInput = z.infer<typeof updateCatalogCategorySchema>;
export type CreateCatalogItemInput = z.infer<typeof createCatalogItemSchema>;
export type UpdateCatalogItemInput = z.infer<typeof updateCatalogItemSchema>;
export type CreateCatalogImageInput = z.infer<typeof createCatalogImageSchema>;
export type CatalogImportInput = z.infer<typeof catalogImportSchema>;

// ---- answers --------------------------------------------------------------------

const isoDateTime = z.iso.datetime();
/** Translated text as stored (`hr` always, other supported locales optional). */
const i18nText = z
  .object(
    Object.fromEntries(
      SUPPORTED_LOCALES.map((locale) => [
        locale,
        locale === 'hr' ? z.string() : z.string().optional(),
      ]),
    ) as Record<(typeof SUPPORTED_LOCALES)[number], z.ZodString | z.ZodOptional<z.ZodString>>,
  )
  .strict();

export const catalogCategoryViewSchema = z
  .object({
    id: uuidSchema,
    name: i18nText,
    sortOrder: z.number().int(),
    station: z.enum(STATIONS),
    version: z.number().int(),
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
  })
  .strict();

export const catalogItemViewSchema = z
  .object({
    id: uuidSchema,
    categoryId: uuidSchema,
    name: i18nText,
    description: i18nText.nullable(),
    imageId: uuidSchema.nullable(),
    /** Where the platform fetches the picture (relative to the API origin). */
    imagePath: z.string().nullable(),
    version: z.number().int(),
    createdAt: isoDateTime,
    updatedAt: isoDateTime,
  })
  .strict();

export const catalogViewSchema = z
  .object({
    categories: z.array(catalogCategoryViewSchema),
    items: z.array(catalogItemViewSchema),
  })
  .strict();

export const catalogImageViewSchema = z
  .object({
    id: uuidSchema,
    status: z.enum(MEDIA_STATUSES),
    contentType: z.string(),
    sizeBytes: z.number().int(),
    width: z.number().int().nullable(),
    height: z.number().int().nullable(),
    rightsNote: z.string(),
    createdAt: isoDateTime,
    contentPath: z.string().nullable(),
  })
  .strict();

export const announcedCatalogImageSchema = z
  .object({
    image: catalogImageViewSchema,
    upload: z
      .object({
        via: z.enum(['storage', 'api']),
        url: z.string(),
        method: z.literal('PUT'),
        headers: z.record(z.string(), z.string()),
        expiresAt: isoDateTime,
      })
      .strict(),
  })
  .strict();

/** The catalogue as the "Dodaj iz kataloga" dialog of one venue needs it. */
export const venueCatalogViewSchema = z
  .object({
    categories: z.array(catalogCategoryViewSchema),
    items: z.array(
      catalogItemViewSchema
        .extend({
          /** Live products of this venue made from the item. */
          alreadyInMenu: z.number().int(),
          /** Where it would go: an existing category of the venue (and whether it is hidden), or a new one. */
          target: z.union([
            z
              .object({
                kind: z.literal('existing'),
                categoryId: uuidSchema,
                name: i18nText,
                hidden: z.boolean(),
              })
              .strict(),
            z.object({ kind: z.literal('new'), name: i18nText }).strict(),
          ]),
        })
        .strict(),
    ),
  })
  .strict();

export const catalogImportedSchema = z
  .object({
    products: z.array(uuidSchema),
    categoriesCreated: z.number().int(),
    images: z.number().int(),
    skipped: z.array(
      z.object({ catalogItemId: uuidSchema, reason: z.literal('already_in_menu') }).strict(),
    ),
  })
  .strict();

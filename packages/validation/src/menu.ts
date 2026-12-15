import {
  IMAGE_UPLOAD,
  MENU_LIMITS,
  MENU_TEXT_LIMITS,
  MODIFIER_SELECTION_LIMITS,
  SORT_ORDER_LIMITS,
} from '@tableflow/shared';
import { z } from 'zod';
import {
  calendarDateSchema,
  i18nTextSchema,
  minorUnitsSchema,
  typeError,
  uuidSchema,
} from './primitives.ts';

/**
 * Request bodies of the menu administration endpoints.
 *
 * Prices are integers in minor units (cents). A price is never a decimal
 * number and never a string here; turning "3,50" into 350 is the client's job
 * (`parseToMinorUnits` in @tableflow/shared).
 *
 * Names and descriptions are plain text written by the venue. They are stored
 * as written and must be ENCODED WHEN DISPLAYED; nothing here is ever HTML.
 */

const name = i18nTextSchema(MENU_TEXT_LIMITS.name);
const description = i18nTextSchema(MENU_TEXT_LIMITS.description, true);
const flag = z.boolean(typeError('must_be_boolean'));
const sortOrder = z
  .number(typeError('must_be_integer'))
  .int('must_be_integer')
  .min(SORT_ORDER_LIMITS.min, 'too_small')
  .max(SORT_ORDER_LIMITS.max, 'too_large');

/** A key that is present but undefined (not reachable from JSON) is not a change. */
const hasAnyField = (value: Record<string, unknown>) =>
  Object.values(value).some((entry) => entry !== undefined);

// ---- categories -------------------------------------------------------------

const categoryFields = { name, sortOrder, active: flag };

export const createCategorySchema = z
  .object({
    name: categoryFields.name,
    sortOrder: categoryFields.sortOrder.optional(),
    active: categoryFields.active.optional(),
  })
  .strict();

export const updateCategorySchema = z
  .object(categoryFields)
  .partial()
  .strict()
  .refine(hasAnyField, 'nothing_to_update');

// ---- products ---------------------------------------------------------------

/** The modifier groups a product offers, in display order. No duplicates. */
const modifierGroupIds = z
  .array(uuidSchema)
  .max(MENU_LIMITS.modifierGroupsPerProduct, 'too_many')
  .refine((ids) => new Set(ids).size === ids.length, 'duplicate_ids');

const productFields = {
  categoryId: uuidSchema,
  name,
  description: description.nullable(),
  /** A READY image of this venue (see the media endpoints), or null for none. */
  imageId: uuidSchema.nullable(),
  /** Gross price in minor units. */
  priceGross: minorUnitsSchema,
  /** The price on `basePriceDate` (A-225), or null for none; see productBasePriceSchema. */
  basePriceGross: minorUnitsSchema.nullable(),
  basePriceDate: calendarDateSchema.nullable(),
  /** Shown in the menu at all. */
  active: flag,
  /** Can be ordered right now ("sold out" when false). */
  available: flag,
  sortOrder,
  modifierGroupIds,
};

export const createProductSchema = z
  .object({
    categoryId: productFields.categoryId,
    name: productFields.name,
    priceGross: productFields.priceGross,
    /** Left out: filled in by itself for a product introduced after the reference date (A-225). */
    basePriceGross: productFields.basePriceGross.optional(),
    basePriceDate: productFields.basePriceDate.optional(),
    description: productFields.description.optional(),
    imageId: productFields.imageId.optional(),
    active: productFields.active.optional(),
    available: productFields.available.optional(),
    sortOrder: productFields.sortOrder.optional(),
    modifierGroupIds: productFields.modifierGroupIds.optional(),
  })
  .strict();

export const updateProductSchema = z
  .object(productFields)
  .partial()
  .strict()
  .refine(hasAnyField, 'nothing_to_update');

/** PATCH /venues/:venueId/products/:productId/availability: this one field, nothing else (A-184). */
export const productAvailabilitySchema = z
  .object({ available: z.boolean(typeError('must_be_boolean')) })
  .strict();

/** PUT /venues/:venueId/products/:productId/price: the price only (the owner, A-213). */
export const productPriceSchema = z.object({ priceGross: productFields.priceGross }).strict();
export type ProductPriceInput = z.infer<typeof productPriceSchema>;

/**
 * PUT /venues/:venueId/products/:productId/base-price (the owner and the
 * platform, A-225): the base price and its date, nothing else. Without a date:
 * the one the product has, or the venue's reference date. `null` removes both.
 * A date after today (in the venue's time zone) is refused by the service.
 */
export const productBasePriceSchema = z
  .object({
    basePriceGross: productFields.basePriceGross,
    basePriceDate: productFields.basePriceDate.optional(),
  })
  .strict();
export type ProductBasePriceInput = z.infer<typeof productBasePriceSchema>;

/** GET /venues/:venueId/products: optionally only the products of one category. */
export const listProductsQuerySchema = z.object({ categoryId: uuidSchema.optional() }).strict();

// ---- modifier groups and modifiers ------------------------------------------

const selectCount = (min: number) =>
  z
    .number(typeError('must_be_integer'))
    .int('must_be_integer')
    .min(min, 'too_small')
    .max(MODIFIER_SELECTION_LIMITS.maxSelect, 'too_large');

const groupFields = {
  name,
  /** How many modifiers a guest must choose at least (0 = optional group). */
  minSelect: selectCount(0),
  /** How many a guest may choose at most. */
  maxSelect: selectCount(1),
  sortOrder,
  active: flag,
};

export const createModifierGroupSchema = z
  .object({
    name: groupFields.name,
    minSelect: groupFields.minSelect.optional(),
    maxSelect: groupFields.maxSelect.optional(),
    sortOrder: groupFields.sortOrder.optional(),
    active: groupFields.active.optional(),
  })
  .strict()
  .refine((value) => (value.minSelect ?? 0) <= (value.maxSelect ?? 1), {
    message: 'min_exceeds_max',
    path: ['minSelect'],
  });

/** Whether min <= max still holds is checked by the service against the stored values. */
export const updateModifierGroupSchema = z
  .object(groupFields)
  .partial()
  .strict()
  .refine(hasAnyField, 'nothing_to_update')
  .refine(
    (value) =>
      value.minSelect === undefined ||
      value.maxSelect === undefined ||
      value.minSelect <= value.maxSelect,
    { message: 'min_exceeds_max', path: ['minSelect'] },
  );

const modifierFields = {
  name,
  /** Added to the unit price, in minor units. Never negative in Lite. */
  priceDeltaGross: minorUnitsSchema,
  active: flag,
  available: flag,
  sortOrder,
};

export const createModifierSchema = z
  .object({
    name: modifierFields.name,
    priceDeltaGross: modifierFields.priceDeltaGross.optional(),
    active: modifierFields.active.optional(),
    available: modifierFields.available.optional(),
    sortOrder: modifierFields.sortOrder.optional(),
  })
  .strict();

export const updateModifierSchema = z
  .object(modifierFields)
  .partial()
  .strict()
  .refine(hasAnyField, 'nothing_to_update');

// ---- media --------------------------------------------------------------------

/**
 * POST /venues/:venueId/media: announces an upload. The declared type and size
 * are only what the upload URL is signed for; what the file really is gets
 * decided by its content when the upload is completed.
 */
export const createMediaUploadSchema = z
  .object({
    contentType: z.enum(IMAGE_UPLOAD.contentTypes, { error: 'unsupported_image_type' }),
    sizeBytes: z
      .number(typeError('must_be_integer'))
      .int('must_be_integer')
      .min(1, 'too_small')
      .max(IMAGE_UPLOAD.maxBytes, 'too_large'),
  })
  .strict();

export type CreateCategoryInput = z.infer<typeof createCategorySchema>;
export type UpdateCategoryInput = z.infer<typeof updateCategorySchema>;
export type CreateProductInput = z.infer<typeof createProductSchema>;
export type UpdateProductInput = z.infer<typeof updateProductSchema>;
export type ProductAvailabilityInput = z.infer<typeof productAvailabilitySchema>;
export type ListProductsQuery = z.infer<typeof listProductsQuerySchema>;
export type CreateModifierGroupInput = z.infer<typeof createModifierGroupSchema>;
export type UpdateModifierGroupInput = z.infer<typeof updateModifierGroupSchema>;
export type CreateModifierInput = z.infer<typeof createModifierSchema>;
export type UpdateModifierInput = z.infer<typeof updateModifierSchema>;
export type CreateMediaUploadInput = z.infer<typeof createMediaUploadSchema>;

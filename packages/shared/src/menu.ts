/**
 * Limits of a venue's menu and of its images.
 *
 * The caps are far above any real café and low enough that the whole menu can
 * be read in one response and that one account cannot fill the database or the
 * object storage.
 */
export const MENU_LIMITS = {
  categoriesPerVenue: 100,
  productsPerVenue: 1000,
  modifierGroupsPerVenue: 200,
  modifiersPerGroup: 50,
  modifierGroupsPerProduct: 10,
  mediaAssetsPerVenue: 2000,
} as const;

/** Lengths mirror the CHECK constraints (`tf_is_valid_i18n(..., n)`). */
export const MENU_TEXT_LIMITS = {
  name: 120,
  description: 2000,
} as const;

/** Mirrors the CHECK on modifier_groups: 0 <= min <= max, 1 <= max <= 50. */
export const MODIFIER_SELECTION_LIMITS = { maxSelect: 50 } as const;

export const SORT_ORDER_LIMITS = { min: 0, max: 100_000 } as const;

/**
 * Image uploads. Only these three raster formats are ever accepted, and they
 * are recognised by their first bytes, not by a file name or a declared type.
 * SVG is never accepted (it is a document that can carry scripts).
 */
export const IMAGE_UPLOAD = {
  contentTypes: ['image/jpeg', 'image/png', 'image/webp'],
  /** Largest upload accepted, in bytes (10 MiB). */
  maxBytes: 10 * 1024 * 1024,
  /** Largest decoded image accepted, in pixels (decompression bomb guard). */
  maxInputPixels: 40_000_000,
  /** The stored image is scaled down so that neither side exceeds this. */
  maxOutputDimension: 1600,
  /** An upload URL is valid this long. */
  uploadUrlTtlSeconds: 300,
} as const;

export type UploadableImageType = (typeof IMAGE_UPLOAD.contentTypes)[number];

/** What every stored image is converted to. */
export const STORED_IMAGE_CONTENT_TYPE = 'image/webp';

export type SniffedImageType = UploadableImageType | undefined;

/**
 * Recognises JPEG, PNG and WebP by their signature. Anything else (including
 * SVG, GIF, TIFF, HEIF and plain text that merely claims to be an image) is
 * `undefined` and must never be handed to an image decoder.
 */
export function sniffImageType(bytes: Uint8Array): SniffedImageType {
  const at = (index: number): number => bytes[index] ?? -1;
  if (bytes.length >= 3 && at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg';
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length >= 8 && png.every((value, index) => at(index) === value)) return 'image/png';
  const ascii = (start: number, text: string): boolean => {
    for (let offset = 0; offset < text.length; offset += 1) {
      if (at(start + offset) !== text.charCodeAt(offset)) return false;
    }
    return true;
  };
  if (bytes.length >= 12 && ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp';
  return undefined;
}

export interface SelectionRule {
  readonly minSelect: number;
  readonly maxSelect: number;
}

/**
 * Whether a guest can satisfy a modifier group at all: it must offer at least
 * `minSelect` modifiers that can be chosen right now. A required group that
 * cannot be satisfied makes its product impossible to order.
 */
export function isSelectionSatisfiable(rule: SelectionRule, selectableModifiers: number): boolean {
  return selectableModifiers >= rule.minSelect;
}

/**
 * Validates a guest's choice for one group: every chosen modifier at most
 * once, and the count within [minSelect, maxSelect]. Used when an order is
 * priced; defined here so that the menu and the order agree.
 */
export function isSelectionValid(rule: SelectionRule, chosen: readonly string[]): boolean {
  return (
    new Set(chosen).size === chosen.length &&
    chosen.length >= rule.minSelect &&
    chosen.length <= rule.maxSelect
  );
}

// ---------------------------------------------------------------------------
// What a guest is offered. Defined once, so that the menu a guest sees and the
// order the server later accepts are decided by the same rules.
// ---------------------------------------------------------------------------

export interface OfferedModifier {
  /** Shown to guests at all. */
  readonly active: boolean;
  /** Can be chosen right now. */
  readonly available: boolean;
}

export interface OfferedGroup extends SelectionRule {
  readonly active: boolean;
  readonly modifiers: readonly OfferedModifier[];
}

/** The modifiers of a group a guest can see. */
export function visibleModifiers<M extends OfferedModifier>(group: {
  readonly modifiers: readonly M[];
}): M[] {
  return group.modifiers.filter((modifier) => modifier.active);
}

/** The modifiers of a group a guest can choose right now. */
export function selectableModifiers<M extends OfferedModifier>(group: {
  readonly modifiers: readonly M[];
}): M[] {
  return group.modifiers.filter((modifier) => modifier.active && modifier.available);
}

/**
 * Whether a group takes part in a product at all. An inactive group is
 * switched off: it is neither shown nor required.
 */
export function isGroupInEffect(group: OfferedGroup): boolean {
  return group.active;
}

/**
 * Whether a product can be ordered right now: it is on the menu, not sold
 * out, and every group in effect can be satisfied with what is selectable.
 * A required group with nothing to choose from makes the product impossible
 * to order, and the guest must see that before trying.
 */
export function isProductOrderable(
  product: { readonly active: boolean; readonly available: boolean },
  groups: readonly OfferedGroup[],
): boolean {
  return (
    product.active &&
    product.available &&
    groups
      .filter(isGroupInEffect)
      .every((group) => isSelectionSatisfiable(group, selectableModifiers(group).length))
  );
}

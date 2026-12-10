import { type IMAGE_UPLOAD, uuidv7 } from '@tableflow/shared';
import { type CatalogImage, type CatalogItem, api, call } from '../api.ts';
import { sendImageBytes } from '../admin/upload-image.ts';
import { fold } from '../guest/search.ts';

/**
 * A catalogue picture (A-194): announced with the right to use it (ticked: A-218), sent where
 * the announcement says, then inspected and re-encoded by the server, as a
 * venue's picture is. Answers the READY picture.
 */
export async function uploadCatalogImage(file: File, rightsNote: string): Promise<CatalogImage> {
  const announced = await call(
    api().POST('/api/v1/platform/catalog/images', {
      body: {
        contentType: file.type as (typeof IMAGE_UPLOAD.contentTypes)[number],
        sizeBytes: file.size,
        rightsNote,
        rightsConfirmed: true,
      },
    }),
  );
  await sendImageBytes(announced.upload, file);
  return call(
    api().POST('/api/v1/platform/catalog/images/{imageId}/complete', {
      params: { path: { imageId: announced.image.id } },
    }),
  );
}

/**
 * The catalogue searched in the browser, as the guest's menu is: case and
 * diacritics do not matter; every word must appear in a name or description,
 * in any of its languages.
 */
export function matchesCatalogSearch(
  item: Pick<CatalogItem, 'name' | 'description'>,
  query: string,
): boolean {
  const words = fold(query).split(' ').filter(Boolean);
  if (words.length === 0) return true;
  const haystack = fold(
    [...Object.values(item.name), ...Object.values(item.description ?? {})].join(' '),
  );
  return words.every((word) => haystack.includes(word));
}

/** A fresh id for a create the server repeats when it comes again (A-194). */
export const newId = (): string => uuidv7();

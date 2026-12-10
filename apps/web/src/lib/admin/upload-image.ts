import { IMAGE_UPLOAD } from '@tableflow/shared';
import { NetworkError, toApiError } from '@tableflow/api-client';
import { type AnnouncedUpload, type MediaView, api, call } from '../api.ts';
import { apiUrl } from './urls.ts';

/** Why a file is refused before anything is sent (the server inspects the content again). */
export type ImageProblem = 'type' | 'size';

/** Only what the API accepts: JPEG, PNG or WebP (never SVG), up to the size limit. */
export function imageProblem(file: Pick<File, 'type' | 'size'>): ImageProblem | null {
  if (!(IMAGE_UPLOAD.contentTypes as readonly string[]).includes(file.type)) return 'type';
  if (file.size < 1 || file.size > IMAGE_UPLOAD.maxBytes) return 'size';
  return null;
}

/**
 * Sends the bytes where the announcement says. A pre-signed storage URL gets
 * NO credentials (the signature is the permission, and the session cookie
 * must never reach the storage host); the API path gets the session cookie.
 */
export async function sendImageBytes(
  upload: AnnouncedUpload['upload'],
  file: Blob,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const viaStorage = upload.via === 'storage';
  let response: Response;
  try {
    response = await fetchImpl(viaStorage ? upload.url : apiUrl(upload.url), {
      method: upload.method,
      headers: upload.headers,
      body: file,
      credentials: viaStorage ? 'omit' : 'include',
      ...(viaStorage ? { referrerPolicy: 'no-referrer' as const } : {}),
    });
  } catch (error) {
    throw new NetworkError(error);
  }
  if (response.ok) return;
  const body: unknown = await response.json().catch(() => null);
  throw toApiError(response.status, body);
}

/**
 * The whole upload: announce, send the bytes, let the server inspect and
 * re-encode them (which strips metadata such as the location). Answers the
 * READY image; a file the server refuses ends in an ApiError.
 * Called only once the right to use the picture is ticked (A-218).
 */
export async function uploadImage(venueId: string, file: File): Promise<MediaView> {
  const params = { path: { venueId } };
  const announced = await call(
    api().POST('/api/v1/venues/{venueId}/media', {
      params,
      body: {
        contentType: file.type as (typeof IMAGE_UPLOAD.contentTypes)[number],
        sizeBytes: file.size,
        rightsConfirmed: true,
      },
    }),
  );
  await sendImageBytes(announced.upload, file);
  return call(
    api().POST('/api/v1/venues/{venueId}/media/{mediaId}/complete', {
      params: { path: { venueId, mediaId: announced.media.id } },
    }),
  );
}

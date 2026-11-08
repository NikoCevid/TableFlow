import { ERROR_CODES, type ErrorCode } from '@tableflow/types';
import createClient, { type Client } from 'openapi-fetch';
import type { paths } from './schema.ts';

export type { paths } from './schema.ts';

/**
 * A failed API call, as the standard error envelope describes it. The UI
 * translates `code`; `message` is English text for developers and is never
 * shown to users.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly details: Readonly<Record<string, unknown>>;
  readonly requestId: string | undefined;
  /** The `Retry-After` of the answer, when it gave a number of seconds. */
  readonly retryAfterSeconds: number | undefined;

  constructor(
    status: number,
    code: ErrorCode,
    details: Record<string, unknown>,
    requestId: string | undefined,
    message: string,
    retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.requestId = requestId;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** The network itself failed (offline, DNS, CORS, server unreachable). Nothing is known to have happened. */
export class NetworkError extends Error {
  constructor(cause: unknown) {
    super('network request failed', { cause });
    this.name = 'NetworkError';
  }
}

function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && (ERROR_CODES as readonly string[]).includes(value);
}

/** Turns an error body into an ApiError; anything unexpected becomes INTERNAL_ERROR. */
export function toApiError(status: number, body: unknown, headers?: Headers): ApiError {
  const error = (body as { error?: Record<string, unknown> } | null)?.error;
  const code = isErrorCode(error?.code) ? error.code : 'INTERNAL_ERROR';
  const details =
    typeof error?.details === 'object' && error.details !== null
      ? (error.details as Record<string, unknown>)
      : {};
  const requestId = typeof error?.request_id === 'string' ? error.request_id : undefined;
  const message = typeof error?.message === 'string' ? error.message : `HTTP ${String(status)}`;
  const retryAfter = Number(headers?.get('retry-after') ?? Number.NaN);
  return new ApiError(
    status,
    code,
    details,
    requestId,
    message,
    Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter : undefined,
  );
}

export type TableFlowClient = Client<paths>;

/**
 * The typed API client (generated from the API's OpenAPI document). Cookies
 * are sent with every request (`credentials: 'include'`): authentication is
 * the HttpOnly session cookie, which scripts can neither read nor send
 * elsewhere.
 */
export function createApiClient(apiOrigin: string, fetchImpl?: typeof fetch): TableFlowClient {
  return createClient<paths>({
    baseUrl: apiOrigin,
    credentials: 'include',
    ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
  });
}

/**
 * Unwraps an openapi-fetch result: the data, or a thrown ApiError. Use for
 * every call, so no caller can mistake a failure for a success.
 */
export async function call<T>(
  request: Promise<{ data?: T; error?: unknown; response: Response }>,
): Promise<T> {
  return (await callWithResponse(request)).data;
}

/** As `call`, also giving the HTTP response (for headers such as `Idempotent-Replayed`). */
export async function callWithResponse<T>(
  request: Promise<{ data?: T; error?: unknown; response: Response }>,
): Promise<{ readonly data: T; readonly response: Response }> {
  let result: { data?: T; error?: unknown; response: Response };
  try {
    result = await request;
  } catch (error) {
    throw new NetworkError(error);
  }
  if (!result.response.ok) {
    throw toApiError(result.response.status, result.error, result.response.headers);
  }
  return { data: result.data as T, response: result.response };
}

import { ApiError, type paths } from '@tableflow/api-client';
import { API_ORIGIN, api, call, ifMatch } from '../api.ts';
import type { FloorPlanDocument } from './elements.ts';

type Json<T> = T extends { content: { 'application/json': infer B } } ? B : never;

const BASE = '/api/v1/platform/venues/{venueId}/floor-plans';

export type FloorPlanSummary = Json<
  paths['/api/v1/platform/venues/{venueId}/floor-plans']['get']['responses']['200']
>[number];
export type FloorPlanDetail = Json<
  paths['/api/v1/platform/venues/{venueId}/floor-plans/{planId}']['get']['responses']['200']
>;
export type PlatformTable = Json<
  paths['/api/v1/platform/venues/{venueId}/floor-plans/tables']['get']['responses']['200']
>[number];
export type CreatedTable = Json<
  paths['/api/v1/platform/venues/{venueId}/floor-plans/tables']['post']['responses']['201']
>;
export type PublishedFloorPlans = Json<
  paths['/api/v1/venues/{venueId}/floor-plans']['get']['responses']['200']
>;

/** The platform administrator's calls for one venue's floor plans (A-183). */
export function floorPlanApi(venueId: string) {
  const venue = { venueId };
  const plan = (planId: string) => ({ venueId, planId });
  const table = (tableId: string) => ({ venueId, tableId });
  return {
    list: () => call(api().GET(BASE, { params: { path: venue } })),
    get: (planId: string) =>
      call(api().GET(`${BASE}/{planId}`, { params: { path: plan(planId) } })),
    create: (name: string) => call(api().POST(BASE, { params: { path: venue }, body: { name } })),
    update: (planId: string, version: number, body: { name?: string; sortOrder?: number }) =>
      call(
        api().PATCH(`${BASE}/{planId}`, {
          params: { path: plan(planId), header: { 'If-Match': ifMatch(version) } },
          body,
        }),
      ),
    remove: (planId: string, version: number) =>
      call(
        api().DELETE(`${BASE}/{planId}`, {
          params: { path: plan(planId), header: { 'If-Match': ifMatch(version) } },
        }),
      ),
    unlock: (planId: string, version: number) =>
      call(
        api().POST(`${BASE}/{planId}/unlock`, {
          params: { path: plan(planId), header: { 'If-Match': ifMatch(version) } },
        }),
      ),
    saveDraft: (planId: string, version: number, document: FloorPlanDocument) =>
      call(
        api().PUT(`${BASE}/{planId}/draft`, {
          params: { path: plan(planId), header: { 'If-Match': ifMatch(version) } },
          body: document,
        }),
      ),
    publish: (planId: string, version: number) =>
      call(
        api().POST(`${BASE}/{planId}/publish`, {
          params: { path: plan(planId), header: { 'If-Match': ifMatch(version) } },
        }),
      ),
    discard: (planId: string, version: number) =>
      call(
        api().POST(`${BASE}/{planId}/discard-draft`, {
          params: { path: plan(planId), header: { 'If-Match': ifMatch(version) } },
        }),
      ),
    tables: () => call(api().GET(`${BASE}/tables`, { params: { path: venue } })),
    createTable: (number: string, capacity: number | null) =>
      call(
        api().POST(`${BASE}/tables`, {
          params: { path: venue },
          body: capacity === null ? { number } : { number, capacity },
        }),
      ),
    updateTable: (
      tableId: string,
      version: number,
      body: { number?: string; capacity?: number | null },
    ) =>
      call(
        api().PATCH(`${BASE}/tables/{tableId}`, {
          params: { path: table(tableId), header: { 'If-Match': ifMatch(version) } },
          body,
        }),
      ),
    removeTable: (tableId: string, version: number) =>
      call(
        api().DELETE(`${BASE}/tables/{tableId}`, {
          params: { path: table(tableId), header: { 'If-Match': ifMatch(version) } },
        }),
      ),
    qrImageUrl: (tableId: string) =>
      `${API_ORIGIN}/api/v1/platform/venues/${encodeURIComponent(venueId)}/floor-plans/tables/${encodeURIComponent(tableId)}/qr/image`,
  };
}

export type FloorPlanApi = ReturnType<typeof floorPlanApi>;

/**
 * A save the server refused because the plan changed elsewhere (another device,
 * a lock). Never written over silently: the page offers to load the newer one.
 */
export function isConflict(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.code === 'VERSION_CONFLICT' ||
      (error.code === 'CONFLICT' && error.details.reason === 'floor_plan_locked'))
  );
}

/** Why the server would not take this document, for the page to say. */
export function refusalReason(
  error: unknown,
): 'unknown_table' | 'table_on_another_floor_plan' | null {
  if (!(error instanceof ApiError)) return null;
  if (error.details.reason === 'table_on_another_floor_plan') return 'table_on_another_floor_plan';
  const issues = error.details.issues;
  if (
    Array.isArray(issues) &&
    issues.some((issue) => (issue as { message?: unknown }).message === 'unknown_table')
  ) {
    return 'unknown_table';
  }
  return null;
}

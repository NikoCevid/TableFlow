'use client';

import { Alert, IconButton } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { useMemo, useRef, useState } from 'react';
import { useResource } from '../../lib/admin/use-resource.ts';
import { api, call } from '../../lib/api.ts';
import type { FloorPlanDocument, FloorPlanElement } from '../../lib/floor-plan/elements.ts';
import { useDarkTheme } from '../../lib/use-dark-theme.ts';
import { useErrorText } from '../error-text.tsx';
import { PlanCanvas, type PlanCanvasHandle, type PlanTable } from './plan-canvas.tsx';

/**
 * The published floor plans as staff see them: nothing can be moved, added or
 * changed, there is no draft. Only zoom and pan. The board's states and its
 * panel come in phase c.
 */
export function FloorPlanView({ venueId }: { readonly venueId: string }) {
  const t = useTranslations('floorPlan');
  const errorText = useErrorText();
  const canvas = useRef<PlanCanvasHandle>(null);
  useDarkTheme();
  const { state } = useResource(
    () =>
      call(api().GET('/api/v1/venues/{venueId}/floor-plans', { params: { path: { venueId } } })),
    [venueId],
  );
  const [activeId, setActiveId] = useState<string | null>(null);
  const tables = useMemo(
    () =>
      new Map<string, PlanTable>(
        state.status === 'ready'
          ? state.value.tables.map((table) => [
              table.id,
              { number: table.number, capacity: table.capacity },
            ])
          : [],
      ),
    [state],
  );

  if (state.status === 'loading') return <p role="status">{t('loading')}</p>;
  if (state.status === 'error') {
    return (
      <Alert tone="danger" live="alert">
        {errorText(state.error)}
      </Alert>
    );
  }
  const plans = state.value.plans;
  if (plans.length === 0) return <p>{t('viewer.none')}</p>;
  const active = plans.find((plan) => plan.id === activeId) ?? plans[0];
  if (active === undefined) return null;
  // A table deleted since the publication is not drawn.
  const document: FloorPlanDocument = {
    ...active.document,
    elements: active.document.elements.filter(
      (element) => element.type !== 'table' || tables.has(element.tableId),
    ),
  };
  const label = (element: FloorPlanElement) =>
    element.type === 'table'
      ? t('table.title', { number: tables.get(element.tableId)?.number ?? '?' })
      : t(`type.${element.type}`);

  return (
    <div className="fp-view">
      <div className="fp-spaces">
        <div role="tablist" aria-label={t('spaces')} className="fp-tabs">
          {plans.map((plan) => (
            <button
              key={plan.id}
              type="button"
              role="tab"
              id={`fp-view-tab-${plan.id}`}
              aria-selected={plan.id === active.id}
              aria-controls="fp-view-panel"
              className="fp-tab"
              onClick={() => {
                setActiveId(plan.id);
              }}
            >
              {plan.name}
            </button>
          ))}
        </div>
        <IconButton
          icon="zoom-out"
          label={t('zoomOut')}
          onClick={() => canvas.current?.zoom(1 / 1.25)}
        />
        <IconButton icon="zoom-in" label={t('zoomIn')} onClick={() => canvas.current?.zoom(1.25)} />
        <IconButton icon="fit" label={t('fit')} onClick={() => canvas.current?.fit()} />
      </div>
      <section
        id="fp-view-panel"
        role="tabpanel"
        aria-labelledby={`fp-view-tab-${active.id}`}
        className="fp-view__stage"
      >
        <PlanCanvas
          key={active.id}
          ref={canvas}
          document={document}
          tables={tables}
          editable={false}
          label={t('canvas', { name: active.name })}
          elementLabel={label}
          captions={{
            bar: t('captions.bar'),
            wc: t('captions.wc'),
            kitchen: t('captions.kitchen'),
          }}
        />
      </section>
    </div>
  );
}

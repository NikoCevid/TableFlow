'use client';

import { Badge, Button, FloorPlanShape, Icon, IconButton } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { type ReactNode, useEffect, useMemo, useRef } from 'react';
import { type TableState, offPlan } from '../../lib/board-tables.ts';
import { minutesSince } from '../../lib/board.ts';
import type { PublishedFloorPlans } from '../../lib/floor-plan/api.ts';
import type { FloorPlanDocument, FloorPlanElement } from '../../lib/floor-plan/elements.ts';
import { PlanCanvas, type PlanCanvasHandle, type PlanTable } from '../floor-plan/plan-canvas.tsx';

type Space = PublishedFloorPlans['plans'][number];
type PublishedTable = PublishedFloorPlans['tables'][number];

/** Pausing ordering from the table's panel (A-212 B); absent for a role that may not. */
export interface OrderingControl {
  readonly busy: boolean;
  readonly onChange: (table: PublishedTable, enabled: boolean) => void;
  /**
   * A-213 B15, only where the venue checks guests' location: let the guests
   * now at this table order without it.
   */
  readonly onLocationPass?: ((table: PublishedTable) => void) | undefined;
}

/**
 * The board by tables (A-187): the published plan with each table in its
 * state. Nothing moves; a table is tapped to see its orders beside the plan.
 */
export function BoardPlan({
  published,
  space,
  states,
  now,
  alertSeconds,
  selectedTableId,
  onSelectTable,
  renderTable,
  header,
  tools,
  ordering,
}: {
  readonly published: PublishedFloorPlans;
  readonly space: Space;
  readonly states: ReadonlyMap<string, TableState>;
  readonly now: number;
  /** The venue's alarm threshold: past it a new table says how long it waits. */
  readonly alertSeconds: number;
  readonly selectedTableId: string | null;
  readonly onSelectTable: (tableId: string | null) => void;
  /** A table's ticket and accepted orders, in its panel (A-212 C). */
  readonly renderTable: (tableId: string) => ReactNode;
  /** Above the plan's card (the board's counts). */
  readonly header?: ReactNode;
  /** The left of the plan's tool bar (the spaces, what waits); the zoom is on its right. */
  readonly tools?: ReactNode;
  readonly ordering?: OrderingControl | undefined;
}) {
  const t = useTranslations('board.plan');
  const tf = useTranslations('floorPlan');
  const canvas = useRef<PlanCanvasHandle>(null);
  const tableInfo = useMemo(
    () => new Map(published.tables.map((table) => [table.id, table])),
    [published.tables],
  );

  const stateText = (state: TableState | undefined) =>
    state === undefined
      ? t('state.free')
      : state.tone === 'new'
        ? t('state.new', { count: state.newCount })
        : t('state.accepted');

  const tables = useMemo(() => {
    const map = new Map<string, PlanTable>();
    for (const table of published.tables) {
      const state = states.get(table.id);
      map.set(table.id, {
        number: table.number,
        capacity: table.capacity,
        tone: state?.tone ?? 'free',
        // A-212 C: each state with an icon and a word, never the colour alone.
        ...(state?.tone === 'new' ? newBadge(state) : {}),
        ...(state?.tone === 'accepted'
          ? { mark: 'check' as const, badge: t('badgeAccepted') }
          : {}),
      });
    }
    return map;

    function newBadge(state: TableState) {
      const minutes = minutesSince(state.waitingSince ?? '', now);
      return minutes * 60 >= alertSeconds
        ? { badge: t('badgeWaiting', { minutes }), badgeIcon: 'alarm' as const }
        : { badge: t('badgeNew', { count: state.newCount }), badgeIcon: 'bell' as const };
    }
  }, [published.tables, states, now, alertSeconds, t]);

  // A table deleted since the publication is not drawn.
  const document: FloorPlanDocument = useMemo(
    () => ({
      ...space.document,
      elements: space.document.elements.filter(
        (element) => element.type !== 'table' || tableInfo.has(element.tableId),
      ),
    }),
    [space.document, tableInfo],
  );
  const selectedElement =
    selectedTableId === null
      ? null
      : (document.elements.find(
          (element) => element.type === 'table' && element.tableId === selectedTableId,
        ) ?? null);

  const label = (element: FloorPlanElement) =>
    element.type === 'table'
      ? t('tableLabel', {
          number: tableInfo.get(element.tableId)?.number ?? '?',
          state: stateText(states.get(element.tableId)),
        })
      : tf(`type.${element.type}`);

  const away = offPlan(published.plans, states);
  const selected = selectedTableId === null ? undefined : states.get(selectedTableId);
  const selectedInfo = selectedTableId === null ? undefined : tableInfo.get(selectedTableId);
  const selectedSpace =
    selectedTableId === null
      ? undefined
      : published.plans.find((plan) =>
          plan.document.elements.some(
            (element) => element.type === 'table' && element.tableId === selectedTableId,
          ),
        );

  return (
    <div className={`board-plan${selectedTableId === null ? '' : ' board-plan--panel'}`}>
      <div className="board-plan__main">
        {header}
        <div className="board-plan__card">
          <div className="board-plan__tools">
            {tools}
            <div className="board-plan__zoom">
              <IconButton
                icon="zoom-out"
                label={tf('zoomOut')}
                iconOnly
                onClick={() => canvas.current?.zoom(1 / 1.25)}
              />
              <IconButton
                icon="zoom-in"
                label={tf('zoomIn')}
                iconOnly
                onClick={() => canvas.current?.zoom(1.25)}
              />
              {/* A-213, 8: back to the whole plan, said in words. */}
              <Button
                variant="secondary"
                className="board-plan__reset"
                data-testid="plan-reset"
                onClick={() => canvas.current?.fit()}
              >
                <Icon name="fit" />
                {t('resetView')}
              </Button>
            </div>
          </div>
          <div className="board-plan__stage">
            <PlanCanvas
              key={space.id}
              ref={canvas}
              document={document}
              tables={tables}
              editable={false}
              selectable
              lockedView
              selectedId={selectedElement?.id ?? null}
              label={t('canvas', { name: space.name })}
              elementLabel={label}
              captions={{
                bar: tf('captions.bar'),
                wc: tf('captions.wc'),
                kitchen: tf('captions.kitchen'),
              }}
              onSelect={(id) => {
                const element = document.elements.find((candidate) => candidate.id === id);
                onSelectTable(element?.type === 'table' ? element.tableId : null);
              }}
            />
          </div>
          {away.length === 0 ? null : (
            <section className="board-plan__away" aria-labelledby="board-away-title">
              <h2 id="board-away-title">{t('offPlan')}</h2>
              <ul>
                {away.map((state) => (
                  <li key={state.tableId}>
                    <button
                      type="button"
                      className={`board-away board-away--${state.tone}`}
                      aria-pressed={state.tableId === selectedTableId}
                      onClick={() => {
                        onSelectTable(state.tableId);
                      }}
                      data-testid="off-plan-table"
                    >
                      <strong>{t('tableTitle', { number: state.number })}</strong>
                      <span>{stateText(state)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <div className="board-plan__foot">
            <ul className="board-legend" aria-label={t('legendTitle')}>
              {(['new', 'accepted', 'free'] as const).map((tone) => (
                <li key={tone}>
                  <svg viewBox="-14 -14 68 68" aria-hidden="true">
                    <FloorPlanShape
                      type="table"
                      w={40}
                      h={40}
                      shape="round"
                      tone={tone}
                      {...(tone === 'accepted' ? { mark: 'check' as const } : {})}
                    />
                  </svg>
                  {t(`legend.${tone}`)}
                </li>
              ))}
            </ul>
            <p className="meta">{t('hint')}</p>
          </div>
        </div>
      </div>

      {selectedTableId === null ? null : (
        <TablePanel
          number={selectedInfo?.number ?? selected?.number ?? '?'}
          info={selectedInfo}
          spaceName={selectedSpace?.name ?? null}
          state={selected}
          renderTable={renderTable}
          ordering={ordering}
          onClose={() => {
            onSelectTable(null);
          }}
        />
      )}
    </div>
  );
}

/** The orders of one table, beside the plan. Closed by its X, Escape or a tap outside. */
function TablePanel({
  number,
  info,
  spaceName,
  state,
  renderTable,
  ordering,
  onClose,
}: {
  readonly number: string;
  readonly info: PublishedTable | undefined;
  readonly spaceName: string | null;
  readonly state: TableState | undefined;
  readonly renderTable: (tableId: string) => ReactNode;
  readonly ordering: OrderingControl | undefined;
  readonly onClose: () => void;
}) {
  const t = useTranslations('board.plan');
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, [number]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  const pending = state?.pendingCount ?? 0;
  const facts = [
    spaceName ?? t('panel.offPlan'),
    ...(info?.capacity === null || info?.capacity === undefined
      ? []
      : [t('panel.seats', { count: info.capacity })]),
  ].join(' · ');
  return (
    <aside
      className={`board-panel${pending > 0 ? ' board-panel--new' : ''}`}
      aria-labelledby="board-panel-title"
      data-testid="board-table-panel"
    >
      {pending > 0 ? (
        <p className="board-panel__eyebrow">
          <Icon name="qr" />
          <span>{t('panel.newQr')}</span>
          <Badge tone="warning" dot>
            {t('panel.newCount', { count: pending })}
          </Badge>
        </p>
      ) : null}
      <header className="board-panel__head">
        <div>
          <h2 id="board-panel-title" ref={heading} tabIndex={-1}>
            {t('tableTitle', { number })}
          </h2>
          <p className="meta">{facts}</p>
          {info === undefined || info.orderingEnabled ? null : (
            <p className="board-panel__paused" data-testid="board-panel-paused">
              <Badge tone="warning">{t('panel.orderingPaused')}</Badge>
            </p>
          )}
          {state === undefined || state.pendingCount === 0 ? null : (
            <p className="board-panel__waiting">
              {t('panel.waiting', { count: state.pendingCount })}
            </p>
          )}
        </div>
        <IconButton icon="close" label={t('panel.close')} iconOnly onClick={onClose} />
      </header>
      {state === undefined ? <p className="meta">{t('panel.none')}</p> : renderTable(state.tableId)}
      {ordering === undefined || info === undefined ? null : (
        <div className="board-panel__ordering">
          <Button
            variant="secondary"
            busy={ordering.busy}
            onClick={() => {
              ordering.onChange(info, !info.orderingEnabled);
            }}
          >
            {info.orderingEnabled ? t('panel.pause', { number }) : t('panel.resume', { number })}
          </Button>
          <p className="meta">
            {info.orderingEnabled ? t('panel.pauseHint') : t('panel.resumeHint')}
          </p>
          {ordering.onLocationPass === undefined ? null : (
            <>
              <Button
                variant="secondary"
                busy={ordering.busy}
                data-testid="location-pass"
                onClick={() => {
                  ordering.onLocationPass?.(info);
                }}
              >
                {t('panel.locationPass', { number })}
              </Button>
              <p className="meta">{t('panel.locationPassHint')}</p>
            </>
          )}
        </div>
      )}
      <p className="board-panel__foot meta">{t('panel.footer')}</p>
    </aside>
  );
}

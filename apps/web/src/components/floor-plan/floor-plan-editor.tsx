'use client';

import { ApiError } from '@tableflow/api-client';
import { uuidv7 } from '@tableflow/shared';
import { Alert, Badge, Button, Dialog, FloorPlanShape, IconButton, TextField } from '@tableflow/ui';
import { EMPTY_FLOOR_PLAN_DOCUMENT } from '@tableflow/validation';
import { useTranslations } from 'next-intl';
import {
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import {
  type FloorPlanDetail,
  type FloorPlanSummary,
  type PlatformTable,
  floorPlanApi,
  isConflict,
  refusalReason,
} from '../../lib/floor-plan/api.ts';
import {
  editorReducer,
  initialEditorState,
  placedTableIds,
} from '../../lib/floor-plan/editor-state.ts';
import {
  type FloorPlanDocument,
  type FloorPlanElement,
  PALETTE,
  type PaletteKind,
  createElement,
  isTableKind,
} from '../../lib/floor-plan/elements.ts';
import { type Point, rotatedBy, sized } from '../../lib/floor-plan/geometry.ts';
import { useAutosave } from '../../lib/floor-plan/use-autosave.ts';
import { formText } from '../../lib/form.ts';
import { ConfirmDialog } from '../admin/confirm-dialog.tsx';
import { useErrorText } from '../error-text.tsx';
import { PlanCanvas, type PlanCanvasHandle, type PlanTable } from './plan-canvas.tsx';
import { ElementInspector, NewTableDialog, PlanInspector, TablePanel } from './panels.tsx';

const EMPTY: FloorPlanDocument = { ...EMPTY_FLOOR_PLAN_DOCUMENT, elements: [] };
/** A pointer that moved less than this from a palette item was a tap. */
const DRAG_SLOP_PX = 10;

const shownDocument = (detail: FloorPlanDetail | null): FloorPlanDocument =>
  detail?.draft ?? detail?.published ?? EMPTY;

/**
 * The floor plan editor of the platform administrator (A-183): spaces as tabs, a
 * palette, the plan, and the selected element's properties. Unlocked, a draft is
 * edited and saves itself; staff go on seeing what is published. Locked, nothing
 * moves.
 */
export function FloorPlanEditor({ venueId }: { readonly venueId: string }) {
  const t = useTranslations('floorPlan');
  const tc = useTranslations('common');
  const errorText = useErrorText();
  const client = useMemo(() => floorPlanApi(venueId), [venueId]);

  const [plans, setPlans] = useState<readonly FloorPlanSummary[] | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [detail, setDetail] = useState<FloorPlanDetail | null>(null);
  const [tables, setTables] = useState<readonly PlatformTable[]>([]);
  const [failure, setFailure] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [state, dispatch] = useReducer(editorReducer, EMPTY, initialEditorState);
  const [armed, setArmed] = useState<PaletteKind | null>(null);
  const [newTableAt, setNewTableAt] = useState<{ kind: PaletteKind; at: Point } | null>(null);
  const [spaceDialog, setSpaceDialog] = useState<'add' | 'rename' | null>(null);
  const [confirm, setConfirm] = useState<'discard' | 'deleteSpace' | 'deleteTable' | null>(null);
  const [confirmError, setConfirmError] = useState<unknown>(null);
  const canvas = useRef<PlanCanvasHandle>(null);
  const version = useRef(0);

  const unlocked = detail?.state === 'UNLOCKED';

  const autosave = useAutosave({
    enabled: unlocked,
    document: state.document,
    revision: state.revision,
    version: detail?.version ?? 0,
    save: (ver, document) => client.saveDraft(detail?.id ?? '', ver, document),
    onSaved: (ver) => {
      version.current = ver;
      setDetail((current) => (current === null ? current : { ...current, version: ver }));
    },
  });
  const { reset: resetAutosave } = autosave;

  /** Shows a plan as the server has it: nothing on screen is unsaved afterwards. */
  const revision = useRef(state.revision);
  useEffect(() => {
    revision.current = state.revision;
  });
  const show = useCallback(
    (next: FloorPlanDetail) => {
      version.current = next.version;
      setDetail(next);
      // Loading keeps the revision: what is shown now is what the server has.
      dispatch({ type: 'load', document: shownDocument(next) });
      resetAutosave(revision.current);
    },
    [resetAutosave],
  );

  const loadPlans = useCallback(
    async (select?: string | null) => {
      const list = await client.list();
      setPlans(list);
      const wanted = select ?? activeId;
      const chosen = list.find((plan) => plan.id === wanted) ?? list[0] ?? null;
      setActiveId(chosen?.id ?? null);
      if (chosen === null) setDetail(null);
      else show(await client.get(chosen.id));
    },
    [client, activeId, show],
  );

  useEffect(() => {
    let cancelled = false;
    const live = () => !cancelled;
    const load = async () => {
      const [list, venueTables] = await Promise.all([client.list(), client.tables()]);
      if (!live()) return;
      setPlans(list);
      setTables(venueTables);
      const first = list[0];
      if (first === undefined) return;
      setActiveId(first.id);
      const loaded = await client.get(first.id);
      if (live()) show(loaded);
    };
    load().catch((error: unknown) => {
      if (live()) setFailure(error);
    });
    return () => {
      cancelled = true;
    };
  }, [client, show]);

  /** Runs a change of the plan as a whole, showing what went wrong. */
  const act = async (step: () => Promise<void>) => {
    setBusy(true);
    setFailure(null);
    setNotice(null);
    try {
      await step();
    } catch (error) {
      if (isConflict(error) && activeId !== null) {
        setNotice(t('save.conflict'));
        show(await client.get(activeId));
      } else {
        setFailure(error);
      }
    } finally {
      setBusy(false);
    }
  };

  const switchTo = (planId: string) => {
    if (planId === activeId) return;
    void act(async () => {
      if (unlocked) await autosave.flush();
      setActiveId(planId);
      setArmed(null);
      dispatch({ type: 'select', id: null });
      show(await client.get(planId));
    });
  };

  const unlock = () =>
    act(async () => {
      if (detail === null) return;
      const change = await client.unlock(detail.id, version.current);
      show(change.plan);
    });

  const publish = () =>
    act(async () => {
      if (detail === null) return;
      if (!(await autosave.flush())) return;
      const change = await client.publish(detail.id, version.current);
      show(change.plan);
      dispatch({ type: 'select', id: null });
      setArmed(null);
      setTables(await client.tables());
      setNotice(t('published'));
      await loadPlans(detail.id);
    });

  const discard = async () => {
    if (detail === null) return;
    setBusy(true);
    setConfirmError(null);
    try {
      await autosave.flush();
      const change = await client.discard(detail.id, version.current);
      show(change.plan);
      dispatch({ type: 'select', id: null });
      setArmed(null);
      setConfirm(null);
    } catch (error) {
      setConfirmError(error);
    } finally {
      setBusy(false);
    }
  };

  const reloadNewer = () =>
    act(async () => {
      if (activeId !== null) show(await client.get(activeId));
    });

  // ---- spaces ---------------------------------------------------------------

  const saveSpace = async (name: string) => {
    if (spaceDialog === 'add') {
      const created = await client.create(name);
      setSpaceDialog(null);
      await loadPlans(created.id);
      return;
    }
    if (detail === null) return;
    const renamed = await client.update(detail.id, version.current, { name });
    setSpaceDialog(null);
    show(renamed);
    await loadPlans(detail.id);
  };

  const moveSpace = (direction: -1 | 1) =>
    act(async () => {
      if (plans === null || activeId === null) return;
      const index = plans.findIndex((plan) => plan.id === activeId);
      const other = plans[index + direction];
      const current = plans[index];
      if (other === undefined || current === undefined) return;
      // Swap places; with equal numbers the one moved goes before or after.
      const [a, b] =
        current.sortOrder === other.sortOrder
          ? [other.sortOrder + direction, other.sortOrder]
          : [other.sortOrder, current.sortOrder];
      await client.update(current.id, current.version, { sortOrder: Math.max(0, a) });
      await client.update(other.id, other.version, { sortOrder: Math.max(0, b) });
      await loadPlans(current.id);
    });

  const deleteSpace = async () => {
    if (detail === null) return;
    setBusy(true);
    setConfirmError(null);
    try {
      await client.remove(detail.id, version.current);
      setConfirm(null);
      await loadPlans(null);
    } catch (error) {
      setConfirmError(error);
    } finally {
      setBusy(false);
    }
  };

  // ---- elements --------------------------------------------------------------

  const tableById = useMemo(() => new Map(tables.map((table) => [table.id, table])), [tables]);
  const planTables = useMemo(
    () =>
      new Map<string, PlanTable>(
        tables.map((table) => [
          table.id,
          {
            number: table.number,
            capacity: table.capacity,
            pending: table.awaitingFloorPlan,
            ...(table.awaitingFloorPlan ? { markTitle: t('pendingBadge') } : {}),
          },
        ]),
      ),
    [tables, t],
  );
  const placed = placedTableIds(state.document);
  const selected = state.document.elements.find((element) => element.id === state.selectedId);

  const place = (kind: PaletteKind, at: Point) => {
    setArmed(null);
    if (isTableKind(kind)) {
      setNewTableAt({ kind, at });
      return;
    }
    dispatch({
      type: 'add',
      element: createElement(kind, uuidv7(), at, state.document, { text: t('defaultLabel') }),
    });
  };

  const placeTable = (table: PlatformTable, created: boolean) => {
    if (newTableAt === null) return;
    if (created) setTables((current) => [...current, table]);
    dispatch({
      type: 'add',
      element: createElement(newTableAt.kind, uuidv7(), newTableAt.at, state.document, {
        tableId: table.id,
      }),
    });
    setNewTableAt(null);
  };

  const center = (): Point => ({ x: state.document.width / 2, y: state.document.height / 2 });

  /** A palette item: a tap arms it, a drag drops it where it is let go. */
  const onPalettePointerDown = (kind: PaletteKind, event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    const start = { x: event.clientX, y: event.clientY };
    let dragged = false;
    const onMove = (move: PointerEvent) => {
      if (Math.hypot(move.clientX - start.x, move.clientY - start.y) > DRAG_SLOP_PX) dragged = true;
    };
    const onUp = (up: PointerEvent) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (!dragged) {
        setArmed((current) => (current === kind ? null : kind));
        return;
      }
      const at = canvas.current?.planPointAt(up.clientX, up.clientY) ?? null;
      if (at !== null) place(kind, at);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!unlocked) return;
    const target = event.target as HTMLElement;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    const step = event.shiftKey ? 50 : 10;
    const moves: Record<string, readonly [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    };
    const move = moves[event.key];
    let handled = true;
    if (mod && key === 'z') {
      dispatch({ type: event.shiftKey ? 'redo' : 'undo' });
    } else if (mod && key === 'y') {
      dispatch({ type: 'redo' });
    } else if (event.key === 'Escape') {
      setArmed(null);
      dispatch({ type: 'select', id: null });
    } else if (selected === undefined) {
      handled = false;
    } else if (mod && key === 'd') {
      dispatch({ type: 'duplicate', id: selected.id, newId: uuidv7() });
    } else if (move !== undefined) {
      dispatch({ type: 'move', id: selected.id, dx: move[0], dy: move[1] });
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      dispatch({ type: 'remove', id: selected.id });
    } else if (event.key === '[' || event.key === ']') {
      dispatch({ type: 'replace', element: rotatedBy(selected, event.key === '[' ? -15 : 15) });
    } else {
      handled = false;
    }
    if (handled) event.preventDefault();
  };

  const elementLabel = (element: FloorPlanElement) =>
    element.type === 'table'
      ? tableById.get(element.tableId)?.awaitingFloorPlan === true
        ? t('table.titlePending', { number: tableById.get(element.tableId)?.number ?? '?' })
        : t('table.title', { number: tableById.get(element.tableId)?.number ?? '?' })
      : element.type === 'label'
        ? `${t('type.label')}: ${element.text}`
        : t(`type.${element.type}`);

  const captions = { bar: t('captions.bar'), wc: t('captions.wc'), kitchen: t('captions.kitchen') };
  const refused = autosave.status.kind === 'error' ? refusalReason(autosave.status.error) : null;
  const activePlan = plans?.find((plan) => plan.id === activeId) ?? null;
  const index = plans?.findIndex((plan) => plan.id === activeId) ?? -1;

  if (plans === null) {
    return failure === null ? (
      <p role="status">{tc('loading')}</p>
    ) : (
      <Alert tone="danger" live="alert">
        {errorText(failure)}
      </Alert>
    );
  }

  return (
    <div className="fp-editor" onKeyDown={onKeyDown}>
      <div className="fp-spaces">
        <div role="tablist" aria-label={t('spaces')} className="fp-tabs">
          {plans.map((plan) => (
            <button
              key={plan.id}
              type="button"
              role="tab"
              id={`fp-tab-${plan.id}`}
              aria-selected={plan.id === activeId}
              aria-controls="fp-panel"
              className="fp-tab"
              onClick={() => {
                switchTo(plan.id);
              }}
            >
              {plan.name}
              {plan.state === 'UNLOCKED' ? (
                <span className="fp-tab__dot" aria-hidden="true" />
              ) : null}
            </button>
          ))}
        </div>
        <Button
          variant="secondary"
          onClick={() => {
            setSpaceDialog('add');
          }}
        >
          {t('addSpace')}
        </Button>
        {activePlan === null ? null : (
          <>
            <Button
              variant="ghost"
              onClick={() => {
                setSpaceDialog('rename');
              }}
            >
              {t('rename')}
            </Button>
            <IconButton
              icon="left"
              label={t('moveLeft')}
              disabled={index <= 0 || busy}
              onClick={() => void moveSpace(-1)}
            />
            <IconButton
              icon="right"
              label={t('moveRight')}
              disabled={index < 0 || index >= plans.length - 1 || busy}
              onClick={() => void moveSpace(1)}
            />
            <Button
              variant="ghost"
              onClick={() => {
                setConfirmError(null);
                setConfirm('deleteSpace');
              }}
            >
              {t('deleteSpace')}
            </Button>
          </>
        )}
      </div>

      {failure === null ? null : (
        <Alert tone="danger" live="alert" className="board-notice">
          {errorText(failure)}
        </Alert>
      )}
      {notice === null ? null : (
        <Alert tone="info" live="status" className="board-notice">
          {notice}
        </Alert>
      )}

      {detail === null ? (
        <p className="fp-empty">{t('noSpaces')}</p>
      ) : (
        <section
          id="fp-panel"
          role="tabpanel"
          aria-labelledby={`fp-tab-${detail.id}`}
          className="fp-workspace"
        >
          <div className="fp-toolbar">
            <Badge tone={unlocked ? 'warning' : 'accent'}>
              <span data-testid="fp-state">{t(`state.${detail.state}`)}</span>
            </Badge>
            <span className="meta fp-toolbar__hint">
              {detail.publishedNumber === null
                ? t('neverPublished')
                : unlocked
                  ? t('unlockedHint')
                  : t('lockedHint')}
            </span>
            {unlocked ? <SaveStatus status={autosave.status} onRetry={autosave.retry} /> : null}
            <div className="fp-toolbar__actions">
              {unlocked ? (
                <>
                  <IconButton
                    icon="undo"
                    label={t('undo')}
                    disabled={state.past.length === 0}
                    onClick={() => {
                      dispatch({ type: 'undo' });
                    }}
                  />
                  <IconButton
                    icon="redo"
                    label={t('redo')}
                    disabled={state.future.length === 0}
                    onClick={() => {
                      dispatch({ type: 'redo' });
                    }}
                  />
                </>
              ) : null}
              <IconButton
                icon="zoom-out"
                label={t('zoomOut')}
                onClick={() => canvas.current?.zoom(1 / 1.25)}
              />
              <IconButton
                icon="zoom-in"
                label={t('zoomIn')}
                onClick={() => canvas.current?.zoom(1.25)}
              />
              <IconButton icon="fit" label={t('fit')} onClick={() => canvas.current?.fit()} />
              {unlocked ? (
                <>
                  {detail.publishedNumber === null ? null : (
                    <Button
                      variant="secondary"
                      disabled={busy}
                      onClick={() => {
                        setConfirmError(null);
                        setConfirm('discard');
                      }}
                    >
                      {t('discard')}
                    </Button>
                  )}
                  <Button
                    busy={busy}
                    disabled={autosave.status.kind === 'conflict'}
                    onClick={() => void publish()}
                  >
                    {t('publish')}
                  </Button>
                </>
              ) : (
                <Button busy={busy} onClick={() => void unlock()}>
                  {t('unlock')}
                </Button>
              )}
            </div>
          </div>

          {autosave.status.kind === 'conflict' ? (
            <Alert tone="warning" live="alert" className="board-notice fp-conflict">
              <span>{t('save.conflict')}</span>{' '}
              <Button variant="secondary" onClick={() => void reloadNewer()}>
                {t('save.reload')}
              </Button>
            </Alert>
          ) : null}
          {refused === null ? null : (
            <Alert tone="danger" live="alert" className="board-notice">
              {t(`refused.${refused}`)}
            </Alert>
          )}

          <div className={`fp-body${unlocked ? '' : ' fp-body--locked'}`}>
            {unlocked ? (
              <aside className="fp-palette" aria-labelledby="fp-palette-title">
                <h2 id="fp-palette-title">{t('palette')}</h2>
                <p className="meta">{t('paletteHint')}</p>
                <ul>
                  {PALETTE.map((kind) => (
                    <li key={kind}>
                      <button
                        type="button"
                        className="fp-palette__item"
                        aria-pressed={armed === kind}
                        onPointerDown={(event) => {
                          onPalettePointerDown(kind, event);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            place(kind, center());
                          }
                        }}
                        data-kind={kind}
                      >
                        <PaletteIcon kind={kind} />
                        <span>{t(`kind.${kind}`)}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </aside>
            ) : null}

            <div className="fp-stage">
              {armed === null ? null : (
                <p className="fp-armed" role="status">
                  {t('placing', { kind: t(`kind.${armed}`) })}{' '}
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setArmed(null);
                    }}
                  >
                    {t('cancelPlacing')}
                  </Button>
                </p>
              )}
              <PlanCanvas
                ref={canvas}
                document={state.document}
                tables={planTables}
                editable={unlocked}
                selectedId={unlocked ? state.selectedId : null}
                armed={armed !== null}
                label={t('canvas', { name: detail.name })}
                elementLabel={elementLabel}
                captions={captions}
                onSelect={(id) => {
                  if (unlocked) dispatch({ type: 'select', id });
                }}
                onChange={(element) => {
                  dispatch({ type: 'replace', element });
                }}
                onPlace={(at) => {
                  if (armed !== null) place(armed, at);
                }}
              />
              <ul className="fp-legend" aria-label={t('legend.title')}>
                <li>
                  <LegendTable tone="free" />
                  {t('legend.active')}
                </li>
                <li>
                  <LegendTable tone="pending" />
                  {t('legend.pending')}
                </li>
                {unlocked ? (
                  <li>
                    <svg viewBox="0 0 40 40" width="28" height="28" aria-hidden="true">
                      <rect
                        x="4"
                        y="4"
                        width="32"
                        height="32"
                        className="plan-selection"
                        strokeWidth="3"
                      />
                    </svg>
                    {t('legend.selected')}
                  </li>
                ) : null}
              </ul>
            </div>

            {unlocked ? (
              <aside className="fp-inspector" aria-labelledby="fp-inspector-title">
                {selected === undefined ? (
                  <PlanInspector
                    titleId="fp-inspector-title"
                    width={state.document.width}
                    height={state.document.height}
                    onSize={(size) => {
                      dispatch({ type: 'plan', ...size });
                    }}
                  />
                ) : selected.type === 'table' ? (
                  <TablePanel
                    titleId="fp-inspector-title"
                    element={selected}
                    table={tableById.get(selected.tableId) ?? null}
                    client={client}
                    onElement={(element) => {
                      dispatch({ type: 'replace', element });
                    }}
                    onTable={(table) => {
                      setTables((current) =>
                        current.map((t2) => (t2.id === table.id ? table : t2)),
                      );
                    }}
                    onRemoveFromPlan={() => {
                      dispatch({ type: 'remove', id: selected.id });
                    }}
                    onDeleteTable={() => {
                      setConfirmError(null);
                      setConfirm('deleteTable');
                    }}
                  />
                ) : (
                  <ElementInspector
                    titleId="fp-inspector-title"
                    element={selected}
                    title={elementLabel(selected)}
                    onChange={(element) => {
                      dispatch({
                        type: 'replace',
                        element: sized(element, element, state.document),
                      });
                    }}
                    onDuplicate={() => {
                      dispatch({ type: 'duplicate', id: selected.id, newId: uuidv7() });
                    }}
                    onOrder={(to) => {
                      dispatch({ type: 'order', id: selected.id, to });
                    }}
                    onRemove={() => {
                      dispatch({ type: 'remove', id: selected.id });
                    }}
                  />
                )}
              </aside>
            ) : null}
          </div>
        </section>
      )}

      <SpaceDialog
        mode={spaceDialog}
        current={activePlan?.name ?? ''}
        onSave={saveSpace}
        onClose={() => {
          setSpaceDialog(null);
        }}
      />
      <NewTableDialog
        open={newTableAt !== null}
        kind={newTableAt?.kind ?? 'table_round'}
        tables={tables}
        placed={placed}
        client={client}
        onPlace={placeTable}
        onClose={() => {
          setNewTableAt(null);
        }}
      />
      <ConfirmDialog
        open={confirm === 'discard'}
        title={t('discardTitle')}
        body={t('discardBody')}
        confirmLabel={t('discard')}
        busy={busy}
        error={confirmError}
        onConfirm={() => void discard()}
        onClose={() => {
          setConfirm(null);
        }}
      />
      <ConfirmDialog
        open={confirm === 'deleteSpace'}
        title={t('deleteSpaceTitle', { name: activePlan?.name ?? '' })}
        body={t('deleteSpaceBody')}
        confirmLabel={t('deleteSpace')}
        busy={busy}
        error={confirmError}
        onConfirm={() => void deleteSpace()}
        onClose={() => {
          setConfirm(null);
        }}
      />
      <ConfirmDialog
        open={confirm === 'deleteTable'}
        title={t('table.deleteTitle', {
          number:
            selected?.type === 'table' ? (tableById.get(selected.tableId)?.number ?? '?') : '?',
        })}
        body={t('table.deleteBody')}
        confirmLabel={t('table.delete')}
        busy={busy}
        error={confirmError}
        onConfirm={() => {
          if (selected?.type !== 'table') return;
          const table = tableById.get(selected.tableId);
          if (table === undefined) return;
          setBusy(true);
          setConfirmError(null);
          client.removeTable(table.id, table.version).then(
            () => {
              dispatch({ type: 'remove', id: selected.id });
              setTables((current) => current.filter((other) => other.id !== table.id));
              setConfirm(null);
              setBusy(false);
            },
            (error: unknown) => {
              setConfirmError(error);
              setBusy(false);
            },
          );
        }}
        onClose={() => {
          setConfirm(null);
        }}
      />
    </div>
  );
}

function SaveStatus({
  status,
  onRetry,
}: {
  readonly status: ReturnType<typeof useAutosave>['status'];
  readonly onRetry: () => void;
}) {
  const t = useTranslations('floorPlan.save');
  return (
    <span className={`fp-save fp-save--${status.kind}`} role="status" data-testid="fp-save">
      {status.kind === 'error' ? (
        <>
          {t('error')}{' '}
          <Button variant="secondary" onClick={onRetry}>
            {t('retry')}
          </Button>
        </>
      ) : status.kind === 'conflict' ? (
        t('notSaved')
      ) : (
        t(status.kind)
      )}
    </span>
  );
}

function SpaceDialog({
  mode,
  current,
  onSave,
  onClose,
}: {
  readonly mode: 'add' | 'rename' | null;
  readonly current: string;
  readonly onSave: (name: string) => Promise<void>;
  readonly onClose: () => void;
}) {
  const t = useTranslations('floorPlan');
  const tc = useTranslations('common');
  const errorText = useErrorText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  return (
    <Dialog
      open={mode !== null}
      title={mode === 'add' ? t('addSpace') : t('rename')}
      onClose={onClose}
      actions={
        <>
          <Button variant="secondary" onClick={onClose}>
            {tc('cancel')}
          </Button>
          <Button type="submit" form="fp-space-form" busy={busy}>
            {tc('save')}
          </Button>
        </>
      }
    >
      <form
        id="fp-space-form"
        className="tf-stack"
        key={`${mode ?? ''}:${current}`}
        onSubmit={(event) => {
          event.preventDefault();
          const name = formText(new FormData(event.currentTarget), 'name').trim();
          setBusy(true);
          setError(null);
          onSave(name).then(
            () => {
              setBusy(false);
            },
            (failure: unknown) => {
              setError(failure);
              setBusy(false);
            },
          );
        }}
      >
        <TextField
          label={t('spaceName')}
          name="name"
          required
          maxLength={80}
          defaultValue={mode === 'rename' ? current : ''}
          error={
            error instanceof ApiError && error.details.reason === 'floor_plan_name_taken'
              ? t('nameTaken')
              : undefined
          }
        />
        {error === null ||
        (error instanceof ApiError && error.details.reason === 'floor_plan_name_taken') ? null : (
          <Alert tone="danger" live="alert">
            {errorText(error)}
          </Alert>
        )}
      </form>
    </Dialog>
  );
}

/** The palette's little drawing of each kind, with the plan's own shapes. */
/** A small table as the legend shows it. */
function LegendTable({ tone }: { readonly tone: 'free' | 'pending' }) {
  return (
    <svg className="fp-legend__icon" viewBox="-6 -6 52 52" aria-hidden="true">
      <FloorPlanShape
        type="table"
        w={40}
        h={40}
        shape="square"
        tone={tone}
        {...(tone === 'pending' ? { mark: 'pending' as const } : {})}
      />
    </svg>
  );
}

function PaletteIcon({ kind }: { readonly kind: PaletteKind }) {
  const element = createElement(
    kind,
    'icon',
    { x: 0, y: 0 },
    { width: 10_000, height: 10_000 },
    {
      tableId: 'icon',
      text: 'Aa',
    },
  );
  const scale = 36 / Math.max(element.w, element.h);
  return (
    <svg className="fp-palette__icon" viewBox="-20 -20 76 76" aria-hidden="true">
      <g
        transform={`translate(${String(18 - (element.w * scale) / 2)} ${String(18 - (element.h * scale) / 2)}) scale(${String(scale)})`}
      >
        <FloorPlanShape
          type={element.type}
          w={element.w}
          h={element.h}
          {...(element.type === 'table' ? { shape: element.shape } : {})}
          {...(element.type === 'zone' ? { material: element.material } : {})}
          {...(element.type === 'label' ? { text: 'Aa' } : {})}
        />
      </g>
    </svg>
  );
}

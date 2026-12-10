'use client';

import { ApiError } from '@tableflow/api-client';
import { MAX_QR_GRACE_MINUTES, uuidv7 } from '@tableflow/shared';
import {
  createTableSchema,
  createTablesBatchSchema,
  updateTableSchema,
} from '@tableflow/validation';
import { Alert, Badge, Button, Dialog, TextField } from '@tableflow/ui';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { type SubmitEvent, useRef, useState } from 'react';
import { useAdmin } from '../../../../../../components/admin/admin-context.tsx';
import { ConfirmDialog } from '../../../../../../components/admin/confirm-dialog.tsx';
import { useFieldError } from '../../../../../../components/admin/use-field-error.ts';
import { useErrorText } from '../../../../../../components/error-text.tsx';
import {
  type NewQrCode,
  type TableQr,
  type TableView,
  api,
  call,
  ifMatch,
} from '../../../../../../lib/api.ts';
import { useFormat } from '../../../../../../lib/use-format.ts';
import {
  type FieldErrors,
  apiFieldErrors,
  check,
  integerOrNull,
  textOrNull,
} from '../../../../../../lib/admin/form.ts';
import { can } from '../../../../../../lib/admin/permissions.ts';
import { qrIfMatch, qrImageUrl } from '../../../../../../lib/admin/urls.ts';
import { useResource } from '../../../../../../lib/admin/use-resource.ts';
import { formText } from '../../../../../../lib/form.ts';
import { DEFAULT_TIME_ZONE } from '../../../../../../i18n/locales.ts';

/** Grace periods offered when replacing a printed code (minutes; 0 = at once). */
const GRACE_CHOICES = [0, 15, 60, 240, MAX_QR_GRACE_MINUTES] as const;

type Pending =
  | { readonly kind: 'deactivate' | 'delete'; readonly table: TableView }
  | { readonly kind: 'rotate' | 'revoke'; readonly table: TableView; readonly qr: TableQr };

export default function TablesPage() {
  const t = useTranslations();
  const tt = useTranslations('admin.tables');
  const errorText = useErrorText();
  const { venueId, routes, access } = useAdmin();
  // A-213: tables and QR codes are set up by the platform. The owner sees them,
  // shows and prints a code, and pauses ordering on a table (as a waiter can).
  const mayWrite = can(access, 'table.write');
  const mayManageQr = can(access, 'qr.manage');
  const mayPause = can(access, 'table.ordering');
  const mayReadQr = mayManageQr || can(access, 'qr.read');
  const { state, reload, reloaded } = useResource(
    () => call(api().GET('/api/v1/venues/{venueId}/tables', { params: { path: { venueId } } })),
    [venueId],
  );
  const [editing, setEditing] = useState<TableView | 'new' | null>(null);
  const [qrOf, setQrOf] = useState<TableView | null>(null);
  const [issued, setIssued] = useState<{ table: TableView; code: NewQrCode } | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  // A row waits for its change AND the reload: a second click must use the new version.
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rangeOpen, setRangeOpen] = useState(false);
  const [addingNext, setAddingNext] = useState(false);
  // "Dodaj još jedan" (A-212): one Idempotency-Key per table wanted. A failed
  // try keeps it, so tapping again repeats THAT request (a lost answer never
  // makes a second table); a success starts the next one with a new key.
  const nextKey = useRef<string | null>(null);
  const tables = state.status === 'ready' ? state.value : [];
  // The model of a copy: the table added last that does not wait for its floor plan.
  const lastTable = tables.filter((table) => !table.awaitingFloorPlan).at(-1) ?? null;

  const added = (result: { tables: readonly TableView[]; skipped: readonly string[] }) => {
    const first = result.tables[0];
    const last = result.tables.at(-1);
    const made =
      first === undefined || last === undefined
        ? tt('addedNone')
        : result.tables.length === 1
          ? tt('addedOne', { number: first.number })
          : tt('addedMany', {
              count: result.tables.length,
              first: first.number,
              last: last.number,
            });
    const skipped =
      result.skipped.length === 0
        ? ''
        : ` ${tt('skipped', { numbers: result.skipped.join(', ') })}`;
    setIssued(null);
    setNotice({ ok: true, text: `${made}${skipped}` });
    reload();
  };

  const addNext = async () => {
    setNotice(null);
    setAddingNext(true);
    nextKey.current ??= uuidv7();
    try {
      const result = await call(
        api().POST('/api/v1/venues/{venueId}/tables/batch', {
          params: { path: { venueId }, header: { 'Idempotency-Key': nextKey.current } },
          body: { kind: 'next' },
        }),
      );
      nextKey.current = null;
      added(result);
    } catch (error) {
      setNotice({ ok: false, text: errorText(error) });
    } finally {
      setAddingNext(false);
    }
  };

  const path = (tableId: string) => ({ path: { venueId, tableId } });

  /** Someone changed the table meanwhile: show the current state and say so. */
  const conflict = () => {
    setEditing(null);
    setPending(null);
    setIssued(null);
    setNotice({ ok: false, text: t('common.conflict') });
    reload();
  };

  const patch = async (table: TableView, body: Record<string, unknown>) => {
    setNotice(null);
    setBusyId(table.id);
    try {
      await call(
        api().PATCH('/api/v1/venues/{venueId}/tables/{tableId}', {
          params: { ...path(table.id), header: { 'If-Match': ifMatch(table.version) } },
          body,
        }),
      );
    } catch (error) {
      const conflict = error instanceof ApiError && error.code === 'VERSION_CONFLICT';
      setNotice({ ok: false, text: conflict ? t('common.conflict') : errorText(error) });
    }
    await reloaded();
    setBusyId(null);
  };

  // Pausing has its own narrow route (A-212 B): the owner and the waiter.
  const setOrdering = async (table: TableView, orderingEnabled: boolean) => {
    setNotice(null);
    setBusyId(table.id);
    try {
      await call(
        api().PUT('/api/v1/venues/{venueId}/tables/{tableId}/ordering', {
          params: { ...path(table.id), header: { 'If-Match': ifMatch(table.version) } },
          body: { orderingEnabled },
        }),
      );
    } catch (error) {
      const conflict = error instanceof ApiError && error.code === 'VERSION_CONFLICT';
      setNotice({ ok: false, text: conflict ? t('common.conflict') : errorText(error) });
    }
    await reloaded();
    setBusyId(null);
  };

  return (
    <section>
      <div className="admin-section__head">
        <h2 className="admin-title">{tt('title')}</h2>
        <div className="row-actions">
          {mayReadQr ? (
            <Link className="tf-button tf-button--secondary" href={routes.printQr(venueId)}>
              {tt('print')}
            </Link>
          ) : null}
          {mayWrite ? (
            <>
              <Button
                variant="secondary"
                onClick={() => {
                  setRangeOpen(true);
                }}
              >
                {tt('addMany')}
              </Button>
              <Button
                variant="secondary"
                busy={addingNext}
                title={tt('addAnotherHint')}
                onClick={() => void addNext()}
              >
                {tt('addAnother')}
              </Button>
              <Button
                onClick={() => {
                  setEditing('new');
                }}
              >
                {tt('add')}
              </Button>
            </>
          ) : null}
        </div>
      </div>
      {notice === null ? null : (
        <Alert
          tone={notice.ok ? 'success' : 'danger'}
          live={notice.ok ? 'status' : 'alert'}
          className="board-notice"
        >
          {notice.text}
        </Alert>
      )}
      {issued === null ? null : (
        <Alert tone="success" live="status" className="board-notice">
          {tt('newQr')}{' '}
          <a
            href={qrImageUrl(venueId, issued.table.id)}
            download={`stol-${issued.table.number}.png`}
          >
            {tt('download')}
          </a>
        </Alert>
      )}
      {state.status === 'loading' ? <p role="status">{t('common.loading')}</p> : null}
      {state.status === 'error' ? (
        <Alert tone="danger" live="alert">
          {errorText(state.error)}
        </Alert>
      ) : null}
      {state.status === 'ready' && state.value.length === 0 ? <p>{tt('empty')}</p> : null}
      {state.status === 'ready' && state.value.length > 0 ? (
        <table className="tf-table">
          <thead>
            <tr>
              <th scope="col">{tt('number')}</th>
              <th scope="col">{tt('name')}</th>
              <th scope="col">{tt('ordering')}</th>
              <th scope="col">{tt('qr')}</th>
              <th scope="col">{t('common.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {state.value.map((table) => (
              <tr key={table.id} data-testid="table-row" data-number={table.number}>
                <th scope="row">{table.number}</th>
                <td>
                  {table.name ?? t('common.none')}
                  {table.area === null ? null : <span className="muted"> · {table.area}</span>}
                  {table.active ? null : (
                    <>
                      {' '}
                      <Badge tone="warning">{t('common.inactive')}</Badge>
                    </>
                  )}
                </td>
                <td>
                  {table.orderingEnabled ? (
                    tt('orderingOn')
                  ) : (
                    <Badge tone="warning">{tt('orderingPaused')}</Badge>
                  )}
                </td>
                <td>{table.hasActiveQrCode ? <Badge tone="accent">✓</Badge> : tt('qrNone')}</td>
                <td>
                  <fieldset className="row-actions" disabled={busyId === table.id}>
                    <legend className="tf-visually-hidden">{table.number}</legend>
                    {mayWrite ? (
                      <Button
                        variant="secondary"
                        onClick={() => {
                          setEditing(table);
                        }}
                      >
                        {t('common.edit')}
                      </Button>
                    ) : null}
                    {mayPause ? (
                      <Button
                        variant="secondary"
                        onClick={() => void setOrdering(table, !table.orderingEnabled)}
                      >
                        {table.orderingEnabled ? tt('pause') : tt('resume')}
                      </Button>
                    ) : null}
                    {!mayWrite ? null : table.active ? (
                      <Button
                        variant="secondary"
                        onClick={() => {
                          setPending({ kind: 'deactivate', table });
                        }}
                      >
                        {tt('deactivate')}
                      </Button>
                    ) : (
                      <Button
                        variant="secondary"
                        onClick={() => void patch(table, { active: true })}
                      >
                        {tt('activate')}
                      </Button>
                    )}
                    {mayReadQr ? (
                      <Button
                        variant="secondary"
                        onClick={() => {
                          setIssued(null);
                          setQrOf(table);
                        }}
                      >
                        {tt('qr')}
                      </Button>
                    ) : null}
                    {mayWrite ? (
                      <Button
                        variant="ghost"
                        onClick={() => {
                          setPending({ kind: 'delete', table });
                        }}
                      >
                        {t('common.delete')}
                      </Button>
                    ) : null}
                  </fieldset>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}

      <TableDialog
        table={editing}
        onClose={() => {
          setEditing(null);
        }}
        onConflict={conflict}
        onSaved={(result) => {
          setEditing(null);
          if (result !== null) setIssued(result);
          reload();
        }}
      />
      <RangeDialog
        open={rangeOpen}
        model={lastTable}
        onClose={() => {
          setRangeOpen(false);
        }}
        onAdded={(result) => {
          setRangeOpen(false);
          added(result);
        }}
      />
      <QrDialog
        table={qrOf}
        mayManage={mayManageQr}
        onClose={() => {
          setQrOf(null);
        }}
        onRotate={(table, qr) => {
          setQrOf(null);
          setPending({ kind: 'rotate', table, qr });
        }}
        onRevoke={(table, qr) => {
          setQrOf(null);
          setPending({ kind: 'revoke', table, qr });
        }}
      />
      <PendingAction
        pending={pending}
        onClose={() => {
          setPending(null);
        }}
        onConflict={conflict}
        onDone={(result) => {
          setPending(null);
          if (result !== null) setIssued(result);
          reload();
        }}
      />
    </section>
  );
}

/**
 * "Dodaj više" (A-212): a range of numbers in one go, e.g. 1 to 10. Numbers
 * that exist are skipped. Capacity and area start as those of the table added
 * last. One Idempotency-Key per filled-in form: sending the same form again
 * (a lost answer, a second tap) is the same request.
 */
function RangeDialog({
  open,
  model,
  onClose,
  onAdded,
}: {
  readonly open: boolean;
  readonly model: TableView | null;
  readonly onClose: () => void;
  readonly onAdded: (result: { tables: readonly TableView[]; skipped: readonly string[] }) => void;
}) {
  const t = useTranslations();
  const tt = useTranslations('admin.tables');
  const errorText = useErrorText();
  const { venueId } = useAdmin();
  const [errors, setErrors] = useState<FieldErrors>({});
  const fieldError = useFieldError(errors);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const sent = useRef<{ body: string; key: string } | null>(null);

  const close = () => {
    setErrors({});
    setFailure(null);
    sent.current = null;
    onClose();
  };

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const capacity = integerOrNull(formText(form, 'capacity'));
    const area = textOrNull(formText(form, 'area'));
    const checked = check(createTablesBatchSchema, {
      kind: 'range',
      from: formText(form, 'from').trim(),
      to: formText(form, 'to').trim(),
      ...(capacity === null ? {} : { capacity }),
      ...(area === null ? {} : { area }),
    });
    if (!checked.ok) {
      setErrors(checked.errors);
      return;
    }
    setErrors({});
    setFailure(null);
    const body = JSON.stringify(checked.data);
    if (sent.current?.body !== body) sent.current = { body, key: uuidv7() };
    setBusy(true);
    try {
      const result = await call(
        api().POST('/api/v1/venues/{venueId}/tables/batch', {
          params: { path: { venueId }, header: { 'Idempotency-Key': sent.current.key } },
          body: checked.data,
        }),
      );
      sent.current = null;
      onAdded(result);
    } catch (error) {
      setErrors(apiFieldErrors(error) ?? {});
      setFailure(error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      title={tt('addManyTitle')}
      onClose={close}
      actions={
        <>
          <Button variant="secondary" onClick={close}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" form="tables-range-form" busy={busy}>
            {tt('addMany')}
          </Button>
        </>
      }
    >
      <form
        id="tables-range-form"
        className="tf-stack"
        onSubmit={(e) => void submit(e)}
        noValidate
        key={open ? (model?.id ?? 'none') : 'closed'}
      >
        <p className="muted">{tt('rangeHint')}</p>
        <div className="form-grid">
          <TextField label={tt('rangeFrom')} name="from" required error={fieldError('from')} />
          <TextField label={tt('rangeTo')} name="to" required error={fieldError('to')} />
        </div>
        <TextField
          label={tt('capacity')}
          name="capacity"
          inputMode="numeric"
          defaultValue={model?.capacity?.toString() ?? ''}
          error={fieldError('capacity')}
        />
        <TextField
          label={tt('area')}
          name="area"
          defaultValue={model?.area ?? ''}
          error={fieldError('area')}
        />
        {failure === null ? null : (
          <Alert tone="danger" live="alert">
            {errorText(failure)}
          </Alert>
        )}
      </form>
    </Dialog>
  );
}

function TableDialog({
  table,
  onClose,
  onSaved,
  onConflict,
}: {
  readonly table: TableView | 'new' | null;
  readonly onClose: () => void;
  readonly onConflict: () => void;
  readonly onSaved: (issued: { table: TableView; code: NewQrCode } | null) => void;
}) {
  const t = useTranslations();
  const tt = useTranslations('admin.tables');
  const errorText = useErrorText();
  const { venueId } = useAdmin();
  const [errors, setErrors] = useState<FieldErrors>({});
  const fieldError = useFieldError(errors);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const existing = table !== 'new' && table !== null ? table : null;

  const close = () => {
    setErrors({});
    setFailure(null);
    onClose();
  };

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const value = {
      number: formText(form, 'number').trim(),
      name: textOrNull(formText(form, 'name')),
      capacity: integerOrNull(formText(form, 'capacity')),
      area: textOrNull(formText(form, 'area')),
    };
    setFailure(null);
    if (existing === null) {
      const body = Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null));
      const checked = check(createTableSchema, body);
      if (!checked.ok) {
        setErrors(checked.errors);
        return;
      }
      setErrors({});
      setBusy(true);
      try {
        const created = await call(
          api().POST('/api/v1/venues/{venueId}/tables', {
            params: { path: { venueId } },
            body: checked.data,
          }),
        );
        onSaved({ table: created.table, code: created.qrCode });
      } catch (error) {
        setErrors(apiFieldErrors(error) ?? {});
        setFailure(error);
      } finally {
        setBusy(false);
      }
      return;
    }
    const current = existing as unknown as Record<string, unknown>;
    const changes = Object.fromEntries(Object.entries(value).filter(([k, v]) => v !== current[k]));
    const checked = check(updateTableSchema, changes);
    if (!checked.ok) {
      setErrors(checked.errors);
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      await call(
        api().PATCH('/api/v1/venues/{venueId}/tables/{tableId}', {
          params: {
            path: { venueId, tableId: existing.id },
            header: { 'If-Match': ifMatch(existing.version) },
          },
          body: checked.data,
        }),
      );
      onSaved(null);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'VERSION_CONFLICT') {
        setErrors({});
        setFailure(null);
        onConflict();
        return;
      }
      setErrors(apiFieldErrors(error) ?? {});
      setFailure(error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={table !== null}
      title={existing === null ? tt('add') : tt('edit')}
      onClose={close}
      actions={
        <>
          <Button variant="secondary" onClick={close}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" form="table-form" busy={busy}>
            {t('common.save')}
          </Button>
        </>
      }
    >
      <form
        id="table-form"
        className="tf-stack"
        onSubmit={(e) => void submit(e)}
        noValidate
        key={existing?.id ?? 'new'}
      >
        <TextField
          label={tt('number')}
          name="number"
          defaultValue={existing?.number ?? ''}
          required
          error={fieldError('number')}
        />
        <TextField
          label={tt('name')}
          name="name"
          defaultValue={existing?.name ?? ''}
          error={fieldError('name')}
        />
        <TextField
          label={tt('capacity')}
          name="capacity"
          inputMode="numeric"
          defaultValue={existing?.capacity?.toString() ?? ''}
          error={fieldError('capacity')}
        />
        <TextField
          label={tt('area')}
          name="area"
          defaultValue={existing?.area ?? ''}
          error={fieldError('area')}
        />
        {fieldError('') === undefined ? null : (
          <Alert tone="warning" live="alert">
            {fieldError('')}
          </Alert>
        )}
        {failure === null ? null : (
          <Alert tone="danger" live="alert">
            {errorText(failure)}
          </Alert>
        )}
      </form>
    </Dialog>
  );
}

function QrDialog({
  table,
  mayManage,
  onClose,
  onRotate,
  onRevoke,
}: {
  readonly table: TableView | null;
  /** Replace or revoke the code: the platform's (A-213); the owner only shows and prints it. */
  readonly mayManage: boolean;
  readonly onClose: () => void;
  readonly onRotate: (table: TableView, qr: TableQr) => void;
  readonly onRevoke: (table: TableView, qr: TableQr) => void;
}) {
  const { displayDateTime } = useFormat();
  const t = useTranslations();
  const tt = useTranslations('admin.tables');
  const errorText = useErrorText();
  const { venueId } = useAdmin();
  const { state } = useResource(
    () =>
      table === null
        ? Promise.resolve(null)
        : call(
            api().GET('/api/v1/venues/{venueId}/tables/{tableId}/qr', {
              params: { path: { venueId, tableId: table.id } },
            }),
          ),
    [table?.id, venueId],
  );
  const qr = state.status === 'ready' ? state.value : null;
  return (
    <Dialog
      open={table !== null}
      title={table === null ? '' : `${tt('qr')} · ${table.number}`}
      onClose={onClose}
      actions={
        <Button variant="secondary" onClick={onClose}>
          {t('common.close')}
        </Button>
      }
    >
      {table === null ? null : (
        <div className="tf-stack">
          {state.status === 'error' ? (
            <Alert tone="danger" live="alert">
              {errorText(state.error)}
            </Alert>
          ) : null}
          {qr === null ? (
            <p role="status">{t('common.loading')}</p>
          ) : (
            <>
              <p>
                {qr.active === null
                  ? tt('qrNone')
                  : tt('qrActive', { prefix: qr.active.tokenPrefix })}
              </p>
              {qr.inGrace.map((code) =>
                code.graceUntil === null ? null : (
                  <p key={code.id} className="muted">
                    {tt('qrGrace', { time: displayDateTime(code.graceUntil, DEFAULT_TIME_ZONE) })}
                  </p>
                ),
              )}
              {qr.active === null ? null : (
                <>
                  <div className="qr-box">
                    <img
                      src={qrImageUrl(venueId, table.id)}
                      width={200}
                      height={200}
                      alt={`${tt('qr')} ${table.number}`}
                    />
                  </div>
                  <a
                    className="tf-button tf-button--secondary"
                    href={qrImageUrl(venueId, table.id)}
                    download={`stol-${table.number}.png`}
                  >
                    {tt('download')}
                  </a>
                </>
              )}
              <div className="row-actions" hidden={!mayManage}>
                <Button
                  onClick={() => {
                    onRotate(table, qr);
                  }}
                >
                  {tt('rotate')}
                </Button>
                {qr.active === null ? null : (
                  <Button
                    variant="danger"
                    onClick={() => {
                      onRevoke(table, qr);
                    }}
                  >
                    {tt('revoke')}
                  </Button>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </Dialog>
  );
}

function PendingAction({
  pending,
  onClose,
  onDone,
  onConflict,
}: {
  readonly pending: Pending | null;
  readonly onClose: () => void;
  readonly onConflict: () => void;
  readonly onDone: (issued: { table: TableView; code: NewQrCode } | null) => void;
}) {
  const tc = useTranslations('common');
  const tt = useTranslations('admin.tables');
  const { venueId } = useAdmin();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [grace, setGrace] = useState<number>(0);

  const close = () => {
    setError(null);
    setGrace(0);
    onClose();
  };

  const run = async () => {
    if (pending === null) return;
    const table = pending.table;
    const params = { path: { venueId, tableId: table.id } };
    setBusy(true);
    setError(null);
    try {
      switch (pending.kind) {
        case 'deactivate':
          await call(
            api().PATCH('/api/v1/venues/{venueId}/tables/{tableId}', {
              params: { ...params, header: { 'If-Match': ifMatch(table.version) } },
              body: { active: false },
            }),
          );
          onDone(null);
          break;
        case 'delete':
          await call(
            api().DELETE('/api/v1/venues/{venueId}/tables/{tableId}', {
              params: { ...params, header: { 'If-Match': ifMatch(table.version) } },
            }),
          );
          onDone(null);
          break;
        case 'revoke':
          // The code the user SAW: if it was replaced meanwhile, the server refuses.
          await call(
            api().DELETE('/api/v1/venues/{venueId}/tables/{tableId}/qr', {
              params: {
                ...params,
                header: { 'If-Match': qrIfMatch(pending.qr.active?.id ?? null) },
              },
            }),
          );
          onDone(null);
          break;
        case 'rotate': {
          const code = await call(
            api().POST('/api/v1/venues/{venueId}/tables/{tableId}/qr/rotate', {
              params: {
                ...params,
                header: { 'If-Match': qrIfMatch(pending.qr.active?.id ?? null) },
              },
              body: { graceMinutes: grace },
            }),
          );
          onDone({ table, code });
          break;
        }
      }
      setGrace(0);
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === 'VERSION_CONFLICT') {
        setGrace(0);
        onConflict();
      } else {
        setError(failure);
      }
    } finally {
      setBusy(false);
    }
  };

  const number = pending?.table.number ?? '';
  const texts =
    pending === null
      ? { title: '', body: '', confirm: '' }
      : pending.kind === 'rotate'
        ? { title: tt('rotateTitle', { number }), body: tt('rotateBody'), confirm: tt('rotate') }
        : pending.kind === 'revoke'
          ? { title: tt('revokeTitle', { number }), body: tt('revokeBody'), confirm: tt('revoke') }
          : pending.kind === 'delete'
            ? {
                title: tt('deleteTitle', { number }),
                body: tt('deleteBody'),
                confirm: tc('delete'),
              }
            : {
                title: tt('deactivateTitle', { number }),
                body: tt('deactivateBody'),
                confirm: tt('deactivate'),
              };

  return (
    <ConfirmDialog
      open={pending !== null}
      title={texts.title}
      body={texts.body}
      confirmLabel={texts.confirm}
      busy={busy}
      error={error}
      onConfirm={() => void run()}
      onClose={close}
    >
      {pending?.kind === 'rotate' && pending.qr.active !== null ? (
        <label className="tf-field">
          <span className="tf-field__label">{tt('grace')}</span>
          <select
            className="tf-select"
            value={grace}
            onChange={(event) => {
              setGrace(Number(event.currentTarget.value));
            }}
          >
            {GRACE_CHOICES.map((minutes) => (
              <option key={minutes} value={minutes}>
                {minutes === 0 ? tt('graceNone') : tt('graceMinutes', { minutes })}
              </option>
            ))}
          </select>
        </label>
      ) : null}
    </ConfirmDialog>
  );
}

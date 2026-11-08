'use client';

import { ApiError } from '@tableflow/api-client';
import { Alert, Badge, Button, Dialog, TextField } from '@tableflow/ui';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import type { FloorPlanApi, PlatformTable } from '../../lib/floor-plan/api.ts';
import {
  type FloorPlanElement,
  type PaletteKind,
  defaultSeats,
  nextTableNumber,
} from '../../lib/floor-plan/elements.ts';
import { rotatedBy } from '../../lib/floor-plan/geometry.ts';
import { formText } from '../../lib/form.ts';
import { useErrorText } from '../error-text.tsx';

const integerOr = (value: string, fallback: number) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
};

function Rotation({
  element,
  onChange,
}: {
  readonly element: FloorPlanElement;
  readonly onChange: (element: FloorPlanElement) => void;
}) {
  const t = useTranslations('floorPlan');
  return (
    <div className="fp-row">
      <span>{t('rotation', { degrees: element.rotation })}</span>
      <Button
        variant="secondary"
        aria-label={t('rotateLeft')}
        onClick={() => {
          onChange(rotatedBy(element, -15));
        }}
      >
        ⟲
      </Button>
      <Button
        variant="secondary"
        aria-label={t('rotateRight')}
        onClick={() => {
          onChange(rotatedBy(element, 15));
        }}
      >
        ⟳
      </Button>
    </div>
  );
}

/** The room itself, while nothing is selected: its size, and what can be done. */
export function PlanInspector({
  titleId,
  width,
  height,
  onSize,
}: {
  readonly titleId: string;
  readonly width: number;
  readonly height: number;
  readonly onSize: (size: { width: number; height: number }) => void;
}) {
  const t = useTranslations('floorPlan');
  return (
    <div className="tf-stack">
      <h2 id={titleId}>{t('room')}</h2>
      <p className="meta">{t('roomHint')}</p>
      <div className="fp-row">
        <TextField
          label={t('roomWidth')}
          inputMode="numeric"
          defaultValue={String(width)}
          key={`w${String(width)}`}
          onBlur={(event) => {
            onSize({ width: integerOr(event.currentTarget.value, width), height });
          }}
        />
        <TextField
          label={t('roomHeight')}
          inputMode="numeric"
          defaultValue={String(height)}
          key={`h${String(height)}`}
          onBlur={(event) => {
            onSize({ width, height: integerOr(event.currentTarget.value, height) });
          }}
        />
      </div>
      <p className="meta">{t('keyboardHint')}</p>
    </div>
  );
}

/** Size, rotation, text and floor of anything that is not a table. */
export function ElementInspector({
  titleId,
  element,
  title,
  onChange,
  onDuplicate,
  onOrder,
  onRemove,
}: {
  readonly titleId: string;
  readonly element: Exclude<FloorPlanElement, { type: 'table' }>;
  readonly title: string;
  readonly onChange: (element: FloorPlanElement) => void;
  readonly onDuplicate: () => void;
  readonly onOrder: (to: 'front' | 'back') => void;
  readonly onRemove: () => void;
}) {
  const t = useTranslations('floorPlan');
  return (
    <div className="tf-stack" key={element.id}>
      <h2 id={titleId}>{title}</h2>
      <div className="fp-row">
        <TextField
          label={t('width')}
          inputMode="numeric"
          defaultValue={String(element.w)}
          key={`w${String(element.w)}`}
          onBlur={(event) => {
            onChange({ ...element, w: integerOr(event.currentTarget.value, element.w) });
          }}
        />
        <TextField
          label={t('height')}
          inputMode="numeric"
          defaultValue={String(element.h)}
          key={`h${String(element.h)}`}
          onBlur={(event) => {
            onChange({ ...element, h: integerOr(event.currentTarget.value, element.h) });
          }}
        />
      </div>
      <Rotation element={element} onChange={onChange} />
      {element.type === 'label' ? (
        <TextField
          label={t('text')}
          maxLength={60}
          defaultValue={element.text}
          key={element.text}
          onBlur={(event) => {
            const text = event.currentTarget.value.replace(/[<>]/g, '').trim();
            if (text !== '' && text !== element.text) onChange({ ...element, text });
          }}
        />
      ) : null}
      {element.type === 'zone' ? (
        <label className="tf-field">
          <span className="tf-field__label">{t('material')}</span>
          <select
            className="tf-select"
            value={element.material}
            onChange={(event) => {
              onChange({
                ...element,
                material: event.currentTarget.value as typeof element.material,
              });
            }}
          >
            {(['wood', 'tile', 'terrace', 'carpet'] as const).map((material) => (
              <option key={material} value={material}>
                {t(`materials.${material}`)}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <div className="row-actions">
        <Button variant="secondary" onClick={onDuplicate}>
          {t('duplicate')}
        </Button>
        <Button
          variant="secondary"
          onClick={() => {
            onOrder('front');
          }}
        >
          {t('front')}
        </Button>
        <Button
          variant="secondary"
          onClick={() => {
            onOrder('back');
          }}
        >
          {t('back')}
        </Button>
        <Button variant="danger" onClick={onRemove}>
          {t('remove')}
        </Button>
      </div>
    </div>
  );
}

/**
 * A table on the plan: its real table (number, places, QR code) and its shape.
 * Taking it off the plan leaves the table; deleting the table is a separate,
 * confirmed step with the usual rules.
 */
export function TablePanel({
  titleId,
  element,
  table,
  client,
  onElement,
  onTable,
  onRemoveFromPlan,
  onDeleteTable,
}: {
  readonly titleId: string;
  readonly element: Extract<FloorPlanElement, { type: 'table' }>;
  readonly table: PlatformTable | null;
  readonly client: FloorPlanApi;
  readonly onElement: (element: FloorPlanElement) => void;
  readonly onTable: (table: PlatformTable) => void;
  readonly onRemoveFromPlan: () => void;
  readonly onDeleteTable: () => void;
}) {
  const t = useTranslations('floorPlan');
  const tc = useTranslations('common');
  const errorText = useErrorText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);

  const reshape = (shape: 'round' | 'square' | 'rectangle') => {
    if (shape === element.shape) return;
    const side = Math.min(element.w, element.h);
    const size =
      shape === 'rectangle'
        ? { w: element.w === element.h ? element.w * 2 : element.w, h: element.h }
        : { w: side, h: side };
    onElement({ ...element, shape, ...size });
  };

  return (
    <div className="tf-stack fp-table-panel" key={element.id} data-testid="fp-table-panel">
      <h2 id={titleId}>{t('table.title', { number: table?.number ?? '?' })}</h2>
      {table?.awaitingFloorPlan === true ? (
        <Badge tone="warning">{t('table.pending')}</Badge>
      ) : null}
      {table === null ? null : (
        <form
          className="tf-stack"
          key={`${table.id}:${String(table.version)}`}
          onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            const number = formText(form, 'number').trim();
            const capacityText = formText(form, 'capacity').trim();
            const capacity =
              capacityText === '' ? null : integerOr(capacityText, table.capacity ?? 0);
            const body = {
              ...(number !== table.number ? { number } : {}),
              ...(capacity !== table.capacity ? { capacity } : {}),
            };
            if (Object.keys(body).length === 0) return;
            setBusy(true);
            setError(null);
            setSaved(false);
            client.updateTable(table.id, table.version, body).then(
              (updated) => {
                onTable(updated);
                setSaved(true);
                setBusy(false);
              },
              (failure: unknown) => {
                setError(failure);
                setBusy(false);
              },
            );
          }}
        >
          <div className="fp-row">
            <TextField
              label={t('table.number')}
              name="number"
              defaultValue={table.number}
              required
              maxLength={16}
            />
            <TextField
              label={t('table.capacity')}
              name="capacity"
              inputMode="numeric"
              defaultValue={table.capacity === null ? '' : String(table.capacity)}
            />
          </div>
          <div>
            <Button type="submit" variant="secondary" busy={busy}>
              {tc('save')}
            </Button>
          </div>
          {saved ? (
            <Alert tone="success" live="status">
              {t('table.saved')}
            </Alert>
          ) : null}
          {error === null ? null : (
            <Alert tone="danger" live="alert">
              {error instanceof ApiError && error.details.reason === 'table_number_taken'
                ? t('table.numberTaken')
                : errorText(error)}
            </Alert>
          )}
        </form>
      )}
      <label className="tf-field">
        <span className="tf-field__label">{t('table.shape')}</span>
        <select
          className="tf-select"
          value={element.shape}
          onChange={(event) => {
            reshape(event.currentTarget.value as 'round' | 'square' | 'rectangle');
          }}
        >
          {(['round', 'square', 'rectangle'] as const).map((shape) => (
            <option key={shape} value={shape}>
              {t(`table.shapes.${shape}`)}
            </option>
          ))}
        </select>
      </label>
      <Rotation element={element} onChange={onElement} />
      {table?.hasActiveQrCode !== true ? null : (
        <div className="fp-qr qr-print">
          <h3>{t('table.qr')}</h3>
          <div className="qr-box">
            <img
              src={client.qrImageUrl(table.id)}
              width={160}
              height={160}
              alt={`${t('table.qr')} ${table.number}`}
            />
          </div>
          <p className="qr-print__number">{t('table.title', { number: table.number })}</p>
          <div className="row-actions no-print">
            <a
              className="tf-button tf-button--secondary"
              href={client.qrImageUrl(table.id)}
              download={`stol-${table.number}.png`}
            >
              {t('table.download')}
            </a>
            <Button
              variant="secondary"
              onClick={() => {
                window.print();
              }}
            >
              {t('table.print')}
            </Button>
          </div>
        </div>
      )}
      <div className="row-actions">
        <Button variant="secondary" onClick={onRemoveFromPlan}>
          {t('table.removeFromPlan')}
        </Button>
        {table === null ? null : (
          <Button variant="danger" onClick={onDeleteTable}>
            {t('table.delete')}
          </Button>
        )}
      </div>
    </div>
  );
}

/**
 * Where a table goes on the plan: a new real table (with its QR code, inactive
 * until the plan is published), or one of the venue's tables not on this plan.
 */
export function NewTableDialog({
  open,
  kind,
  tables,
  placed,
  client,
  onPlace,
  onClose,
}: {
  readonly open: boolean;
  readonly kind: PaletteKind;
  readonly tables: readonly PlatformTable[];
  readonly placed: ReadonlySet<string>;
  readonly client: FloorPlanApi;
  readonly onPlace: (table: PlatformTable, created: boolean) => void;
  readonly onClose: () => void;
}) {
  const t = useTranslations('floorPlan');
  const tc = useTranslations('common');
  const errorText = useErrorText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const free = tables.filter((table) => !placed.has(table.id));
  const shape =
    kind === 'table_rectangle' ? 'rectangle' : kind === 'table_square' ? 'square' : 'round';

  const close = () => {
    setError(null);
    onClose();
  };

  return (
    <Dialog
      open={open}
      title={t('table.newTitle')}
      onClose={close}
      actions={
        <>
          <Button variant="secondary" onClick={close}>
            {tc('cancel')}
          </Button>
          <Button type="submit" form="fp-new-table" busy={busy}>
            {t('table.create')}
          </Button>
        </>
      }
    >
      <form
        id="fp-new-table"
        className="tf-stack"
        key={open ? 'open' : 'closed'}
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const existing = formText(form, 'existing');
          const chosen = free.find((table) => table.id === existing);
          if (chosen !== undefined) {
            onPlace(chosen, false);
            return;
          }
          const number = formText(form, 'number').trim();
          const capacityText = formText(form, 'capacity').trim();
          const capacity =
            capacityText === '' ? null : integerOr(capacityText, defaultSeats(shape));
          setBusy(true);
          setError(null);
          client.createTable(number, capacity).then(
            (created) => {
              setBusy(false);
              onPlace(created.table, true);
            },
            (failure: unknown) => {
              setError(failure);
              setBusy(false);
            },
          );
        }}
      >
        <p className="meta">{t('table.newHint')}</p>
        <div className="fp-row">
          <TextField
            label={t('table.number')}
            name="number"
            required
            maxLength={16}
            defaultValue={nextTableNumber(tables.map((table) => table.number))}
          />
          <TextField
            label={t('table.capacity')}
            name="capacity"
            inputMode="numeric"
            defaultValue={String(defaultSeats(shape))}
          />
        </div>
        {free.length === 0 ? null : (
          <label className="tf-field">
            <span className="tf-field__label">{t('table.existing')}</span>
            <select className="tf-select" name="existing" defaultValue="">
              <option value="">{t('table.none')}</option>
              {free.map((table) => (
                <option key={table.id} value={table.id}>
                  {t('table.title', { number: table.number })}
                </option>
              ))}
            </select>
          </label>
        )}
        {error === null ? null : (
          <Alert tone="danger" live="alert">
            {error instanceof ApiError && error.details.reason === 'table_number_taken'
              ? t('table.numberTaken')
              : errorText(error)}
          </Alert>
        )}
      </form>
    </Dialog>
  );
}

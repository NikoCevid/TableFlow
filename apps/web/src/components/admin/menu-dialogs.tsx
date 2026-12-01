'use client';

import { IMAGE_UPLOAD } from '@tableflow/shared';
import { Alert, Button, Dialog, TextAreaField, TextField } from '@tableflow/ui';
import {
  createCategorySchema,
  createModifierGroupSchema,
  createModifierSchema,
  createProductSchema,
  updateCategorySchema,
  updateModifierGroupSchema,
  updateModifierSchema,
  updateProductSchema,
} from '@tableflow/validation';
import { useTranslations } from 'next-intl';
import { type ChangeEvent, type ReactNode, type SubmitEvent, useState } from 'react';
import {
  type CategoryView,
  type ModifierGroupView,
  type ModifierView,
  type ProductView,
  type StaffMenu,
  api,
  call,
  ifMatch,
} from '../../lib/api.ts';
import { changedFields, check, integerOrNull, textOrNull } from '../../lib/admin/form.ts';
import { withLocales } from '../../lib/admin/i18n-text.ts';
import { parsePrice, priceInput } from '../../lib/admin/money-input.ts';
import { imageProblem, uploadImage } from '../../lib/admin/upload-image.ts';
import { apiUrl } from '../../lib/admin/urls.ts';
import { formText } from '../../lib/form.ts';
import { useErrorText } from '../error-text.tsx';
import { useAdmin } from './admin-context.tsx';
import { useFieldError } from './use-field-error.ts';
import { useSubmit } from './use-submit.ts';

interface Callbacks {
  readonly onClose: () => void;
  readonly onSaved: () => void;
  readonly onConflict: () => void;
}

/** A form in a dialog: the submit button sits in the dialog's actions. */
function FormDialog({
  open,
  title,
  formId,
  busy,
  disabled = false,
  failure,
  formError,
  onClose,
  onSubmit,
  children,
}: {
  readonly open: boolean;
  readonly title: string;
  readonly formId: string;
  readonly busy: boolean;
  readonly disabled?: boolean;
  readonly failure: unknown;
  /** An error of the whole form (e.g. nothing was changed). */
  readonly formError: string | undefined;
  readonly onClose: () => void;
  readonly onSubmit: (event: SubmitEvent<HTMLFormElement>) => void;
  readonly children: ReactNode;
}) {
  const t = useTranslations('common');
  const errorText = useErrorText();
  return (
    <Dialog
      open={open}
      title={title}
      onClose={onClose}
      actions={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button type="submit" form={formId} busy={busy} disabled={disabled}>
            {t('save')}
          </Button>
        </>
      }
    >
      <form id={formId} className="tf-stack" onSubmit={onSubmit} noValidate>
        {children}
        {formError === undefined ? null : (
          <Alert tone="warning" live="alert">
            {formError}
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

function Checkbox({
  name,
  label,
  defaultChecked,
}: {
  readonly name: string;
  readonly label: string;
  readonly defaultChecked: boolean;
}) {
  return (
    <label className="checkbox">
      <input type="checkbox" name={name} defaultChecked={defaultChecked} />
      {label}
    </label>
  );
}

const checked = (form: FormData, name: string) => form.get(name) === 'on';

/**
 * Where it is prepared (A-205 phase 2c), shown only while the venue has
 * `stations` on. `inherit` adds "as its category" (a product's choice).
 */
function StationField({
  defaultValue,
  inherit,
  error,
}: {
  readonly defaultValue: 'BAR' | 'KITCHEN' | null;
  readonly inherit: boolean;
  readonly error: string | undefined;
}) {
  const t = useTranslations('admin.menu');
  return (
    <label className="tf-field">
      <span className="tf-field__label">{t('station')}</span>
      <select
        className="tf-select"
        name="station"
        defaultValue={defaultValue ?? ''}
        aria-invalid={error === undefined ? undefined : true}
      >
        {inherit ? <option value="">{t('stationOfCategory')}</option> : null}
        <option value="BAR">{t('stationBar')}</option>
        <option value="KITCHEN">{t('stationKitchen')}</option>
      </select>
      {error === undefined ? null : <span className="tf-field__error">{error}</span>}
    </label>
  );
}

const stationOf = (form: FormData): 'BAR' | 'KITCHEN' | null => {
  const value = form.get('station');
  return value === 'BAR' || value === 'KITCHEN' ? value : null;
};

// ---- categories --------------------------------------------------------------

export function CategoryDialog({
  category,
  stations,
  onClose,
  onSaved,
  onConflict,
}: Callbacks & {
  readonly category: CategoryView | 'new' | null;
  /** The venue has `stations` on: the category's station can be set. */
  readonly stations: boolean;
}) {
  const t = useTranslations('admin.menu');
  const { venueId } = useAdmin();
  const form = useSubmit(onSaved, onConflict);
  const fieldError = useFieldError(form.errors);
  const existing = category === 'new' ? null : category;

  const close = () => {
    form.reset();
    onClose();
  };

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const value = {
      name: withLocales(
        existing?.name ?? null,
        formText(data, 'nameHr'),
        textOrNull(formText(data, 'nameEn')),
      ),
      sortOrder: integerOrNull(formText(data, 'sortOrder')) ?? 0,
      active: checked(data, 'active'),
      ...(stations ? { station: stationOf(data) ?? 'BAR' } : {}),
    };
    if (existing === null) {
      void form.submit(check(createCategorySchema, value), (body) =>
        call(
          api().POST('/api/v1/venues/{venueId}/categories', {
            params: { path: { venueId } },
            body,
          }),
        ),
      );
      return;
    }
    void form.submit(check(updateCategorySchema, changedFields(existing, value)), (body) =>
      call(
        api().PATCH('/api/v1/venues/{venueId}/categories/{categoryId}', {
          params: {
            path: { venueId, categoryId: existing.id },
            header: { 'If-Match': ifMatch(existing.version) },
          },
          body,
        }),
      ),
    );
  };

  return (
    <FormDialog
      open={category !== null}
      title={existing === null ? t('addCategory') : t('editCategory')}
      formId="category-form"
      busy={form.busy}
      failure={form.failure}
      formError={fieldError('')}
      onClose={close}
      onSubmit={submit}
    >
      <div key={existing?.id ?? 'new'} className="tf-stack">
        <TextField
          label={t('categoryName')}
          name="nameHr"
          defaultValue={existing?.name.hr ?? ''}
          required
          error={fieldError('name.hr') ?? fieldError('name')}
        />
        <TextField
          label={t('categoryNameEn')}
          name="nameEn"
          defaultValue={existing?.name.en ?? ''}
          error={fieldError('name.en')}
        />
        <TextField
          label={t('sortOrder')}
          name="sortOrder"
          inputMode="numeric"
          defaultValue={String(existing?.sortOrder ?? 0)}
          error={fieldError('sortOrder')}
        />
        <Checkbox name="active" label={t('visible')} defaultChecked={existing?.active ?? true} />
        {stations ? (
          <StationField
            defaultValue={existing?.station ?? 'BAR'}
            inherit={false}
            error={fieldError('station')}
          />
        ) : null}
      </div>
    </FormDialog>
  );
}

// ---- products --------------------------------------------------------------------

interface ProductImage {
  readonly id: string;
  readonly path: string | null;
}

function imageOf(product: ProductView | null): ProductImage | null {
  const id = product?.imageId ?? null;
  return id === null ? null : { id, path: product?.imagePath ?? null };
}

export function ProductDialog({
  target,
  menu,
  stations,
  onClose,
  onSaved,
  onConflict,
}: Callbacks & {
  readonly target: { readonly product: ProductView | null; readonly categoryId: string } | null;
  readonly menu: StaffMenu;
  /** The venue has `stations` on: a product can override its category's station. */
  readonly stations: boolean;
}) {
  const existing = target?.product ?? null;
  // Remounted per product, so that its image and groups start from the product.
  return (
    <ProductForm
      key={target === null ? 'closed' : (existing?.id ?? `new-${target.categoryId}`)}
      open={target !== null}
      existing={existing}
      categoryId={target?.categoryId ?? ''}
      menu={menu}
      stations={stations}
      onClose={onClose}
      onSaved={onSaved}
      onConflict={onConflict}
    />
  );
}

function ProductForm({
  open,
  existing,
  categoryId,
  menu,
  stations,
  onClose,
  onSaved,
  onConflict,
}: Callbacks & {
  readonly open: boolean;
  readonly existing: ProductView | null;
  readonly categoryId: string;
  readonly menu: StaffMenu;
  readonly stations: boolean;
}) {
  const t = useTranslations('admin.menu');
  const errorText = useErrorText();
  const { venueId } = useAdmin();
  const form = useSubmit(onSaved, onConflict);
  const fieldError = useFieldError(form.errors);
  const [image, setImage] = useState<ProductImage | null>(() => imageOf(existing));
  const [groupIds, setGroupIds] = useState<readonly string[]>(existing?.modifierGroupIds ?? []);
  const [uploading, setUploading] = useState(false);
  const [imageError, setImageError] = useState<string | null>(null);

  const close = () => {
    form.reset();
    setImageError(null);
    onClose();
  };

  const pickImage = (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    if (file === undefined) return;
    const problem = imageProblem(file);
    if (problem !== null) {
      setImageError(problem === 'type' ? t('imageType') : t('imageSize'));
      return;
    }
    setImageError(null);
    setUploading(true);
    uploadImage(venueId, file).then(
      (media) => {
        setImage({ id: media.id, path: media.contentPath });
        setUploading(false);
      },
      (error: unknown) => {
        setImageError(errorText(error));
        setUploading(false);
      },
    );
  };

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const price = parsePrice(formText(data, 'price'));
    if (price === null) {
      form.setErrors({ priceGross: 'price' });
      return;
    }
    const descriptionHr = textOrNull(formText(data, 'descriptionHr'));
    const value = {
      categoryId: formText(data, 'categoryId'),
      name: withLocales(
        existing?.name ?? null,
        formText(data, 'nameHr'),
        textOrNull(formText(data, 'nameEn')),
      ),
      description:
        descriptionHr === null ? null : withLocales(existing?.description ?? null, descriptionHr),
      priceGross: price,
      imageId: image?.id ?? null,
      active: checked(data, 'active'),
      available: checked(data, 'available'),
      sortOrder: integerOrNull(formText(data, 'sortOrder')) ?? 0,
      modifierGroupIds: [...groupIds],
      ...(stations ? { station: stationOf(data) } : {}),
    };
    if (existing === null) {
      void form.submit(check(createProductSchema, value), (body) =>
        call(
          api().POST('/api/v1/venues/{venueId}/products', { params: { path: { venueId } }, body }),
        ),
      );
      return;
    }
    void form.submit(check(updateProductSchema, changedFields(existing, value)), (body) =>
      call(
        api().PATCH('/api/v1/venues/{venueId}/products/{productId}', {
          params: {
            path: { venueId, productId: existing.id },
            header: { 'If-Match': ifMatch(existing.version) },
          },
          body,
        }),
      ),
    );
  };

  return (
    <FormDialog
      open={open}
      title={existing === null ? t('addProduct') : t('editProduct')}
      formId="product-form"
      busy={form.busy}
      disabled={uploading}
      failure={form.failure}
      formError={fieldError('')}
      onClose={close}
      onSubmit={submit}
    >
      <label className="tf-field">
        <span className="tf-field__label">{t('category')}</span>
        <select
          className="tf-select"
          name="categoryId"
          defaultValue={existing?.categoryId ?? categoryId}
        >
          {menu.categories.map((category) => (
            <option key={category.id} value={category.id}>
              {category.name.hr}
            </option>
          ))}
        </select>
      </label>
      <TextField
        label={t('productName')}
        name="nameHr"
        defaultValue={existing?.name.hr ?? ''}
        required
        error={fieldError('name.hr') ?? fieldError('name')}
      />
      <TextField
        label={t('productNameEn')}
        name="nameEn"
        defaultValue={existing?.name.en ?? ''}
        error={fieldError('name.en')}
      />
      <TextAreaField
        label={t('description')}
        name="descriptionHr"
        defaultValue={existing?.description?.hr ?? ''}
        error={fieldError('description.hr') ?? fieldError('description')}
      />
      <TextField
        label={t('price', { currency: menu.currency })}
        name="price"
        inputMode="decimal"
        defaultValue={existing === null ? '' : priceInput(existing.priceGross)}
        required
        error={fieldError('priceGross')}
      />
      <TextField
        label={t('sortOrder')}
        name="sortOrder"
        inputMode="numeric"
        defaultValue={String(existing?.sortOrder ?? 0)}
        error={fieldError('sortOrder')}
      />
      <Checkbox name="active" label={t('active')} defaultChecked={existing?.active ?? true} />
      <Checkbox
        name="available"
        label={t('available')}
        defaultChecked={existing?.available ?? true}
      />
      {stations ? (
        <StationField
          defaultValue={existing?.station ?? null}
          inherit
          error={fieldError('station')}
        />
      ) : null}
      <fieldset className="tf-stack">
        <legend>{t('image')}</legend>
        {image === null ? (
          <p className="muted">{t('noImage')}</p>
        ) : image.path === null ? null : (
          <img className="thumb" src={apiUrl(image.path)} alt="" />
        )}
        <label className="tf-field">
          <span className="tf-field__label">{t('uploadImage')}</span>
          <span className="tf-field__hint">{t('imageHint')}</span>
          <input
            type="file"
            accept={IMAGE_UPLOAD.contentTypes.join(',')}
            onChange={pickImage}
            disabled={uploading}
          />
        </label>
        {uploading ? <p role="status">{t('uploading')}</p> : null}
        {imageError === null ? null : (
          <Alert tone="danger" live="alert">
            {imageError}
          </Alert>
        )}
        {fieldError('imageId') === undefined ? null : (
          <span className="tf-field__error">{fieldError('imageId')}</span>
        )}
        {image === null ? null : (
          <div>
            <Button
              variant="ghost"
              onClick={() => {
                setImage(null);
              }}
            >
              {t('removeImage')}
            </Button>
          </div>
        )}
      </fieldset>
      {menu.modifierGroups.length === 0 ? null : (
        <fieldset className="tf-stack">
          <legend>{t('productGroups')}</legend>
          {menu.modifierGroups.map((group) => (
            <label key={group.id} className="checkbox">
              <input
                type="checkbox"
                checked={groupIds.includes(group.id)}
                onChange={(event) => {
                  const on = event.currentTarget.checked;
                  setGroupIds((ids) =>
                    on
                      ? [...ids.filter((id) => id !== group.id), group.id]
                      : ids.filter((id) => id !== group.id),
                  );
                }}
              />
              {group.name.hr}
            </label>
          ))}
          {fieldError('modifierGroupIds') === undefined ? null : (
            <span className="tf-field__error">{fieldError('modifierGroupIds')}</span>
          )}
        </fieldset>
      )}
    </FormDialog>
  );
}

// ---- modifier groups and modifiers ---------------------------------------------

export function GroupDialog({
  group,
  onClose,
  onSaved,
  onConflict,
}: Callbacks & { readonly group: ModifierGroupView | 'new' | null }) {
  const t = useTranslations('admin.menu');
  const { venueId } = useAdmin();
  const form = useSubmit(onSaved, onConflict);
  const fieldError = useFieldError(form.errors);
  const existing = group === 'new' ? null : group;

  const close = () => {
    form.reset();
    onClose();
  };

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const value = {
      name: withLocales(existing?.name ?? null, formText(data, 'nameHr')),
      minSelect: integerOrNull(formText(data, 'minSelect')) ?? 0,
      maxSelect: integerOrNull(formText(data, 'maxSelect')) ?? 1,
      sortOrder: integerOrNull(formText(data, 'sortOrder')) ?? 0,
      active: checked(data, 'active'),
    };
    if (existing === null) {
      void form.submit(check(createModifierGroupSchema, value), (body) =>
        call(
          api().POST('/api/v1/venues/{venueId}/modifier-groups', {
            params: { path: { venueId } },
            body,
          }),
        ),
      );
      return;
    }
    const { modifiers: _modifiers, ...current } = existing;
    void form.submit(check(updateModifierGroupSchema, changedFields(current, value)), (body) =>
      call(
        api().PATCH('/api/v1/venues/{venueId}/modifier-groups/{groupId}', {
          params: {
            path: { venueId, groupId: existing.id },
            header: { 'If-Match': ifMatch(existing.version) },
          },
          body,
        }),
      ),
    );
  };

  return (
    <FormDialog
      open={group !== null}
      title={existing === null ? t('addGroup') : t('editGroup')}
      formId="group-form"
      busy={form.busy}
      failure={form.failure}
      formError={fieldError('')}
      onClose={close}
      onSubmit={submit}
    >
      <div key={existing?.id ?? 'new'} className="tf-stack">
        <TextField
          label={t('groupName')}
          name="nameHr"
          defaultValue={existing?.name.hr ?? ''}
          required
          error={fieldError('name.hr') ?? fieldError('name')}
        />
        <TextField
          label={t('minSelect')}
          name="minSelect"
          inputMode="numeric"
          defaultValue={String(existing?.minSelect ?? 0)}
          error={fieldError('minSelect')}
        />
        <TextField
          label={t('maxSelect')}
          name="maxSelect"
          inputMode="numeric"
          defaultValue={String(existing?.maxSelect ?? 1)}
          error={fieldError('maxSelect')}
        />
        <TextField
          label={t('sortOrder')}
          name="sortOrder"
          inputMode="numeric"
          defaultValue={String(existing?.sortOrder ?? 0)}
          error={fieldError('sortOrder')}
        />
        <Checkbox name="active" label={t('visible')} defaultChecked={existing?.active ?? true} />
      </div>
    </FormDialog>
  );
}

export function ModifierDialog({
  target,
  currency,
  onClose,
  onSaved,
  onConflict,
}: Callbacks & {
  readonly target: {
    readonly group: ModifierGroupView;
    readonly modifier: ModifierView | null;
  } | null;
  readonly currency: string;
}) {
  const t = useTranslations('admin.menu');
  const { venueId } = useAdmin();
  const form = useSubmit(onSaved, onConflict);
  const fieldError = useFieldError(form.errors);
  const existing = target?.modifier ?? null;

  const close = () => {
    form.reset();
    onClose();
  };

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (target === null) return;
    const data = new FormData(event.currentTarget);
    const priceText = formText(data, 'priceDelta').trim();
    const delta = priceText === '' ? 0 : parsePrice(priceText);
    if (delta === null) {
      form.setErrors({ priceDeltaGross: 'price' });
      return;
    }
    const value = {
      name: withLocales(existing?.name ?? null, formText(data, 'nameHr')),
      priceDeltaGross: delta,
      active: checked(data, 'active'),
      available: checked(data, 'available'),
      sortOrder: integerOrNull(formText(data, 'sortOrder')) ?? 0,
    };
    const groupId = target.group.id;
    if (existing === null) {
      void form.submit(check(createModifierSchema, value), (body) =>
        call(
          api().POST('/api/v1/venues/{venueId}/modifier-groups/{groupId}/modifiers', {
            params: { path: { venueId, groupId } },
            body,
          }),
        ),
      );
      return;
    }
    void form.submit(check(updateModifierSchema, changedFields(existing, value)), (body) =>
      call(
        api().PATCH('/api/v1/venues/{venueId}/modifier-groups/{groupId}/modifiers/{modifierId}', {
          params: {
            path: { venueId, groupId, modifierId: existing.id },
            header: { 'If-Match': ifMatch(existing.version) },
          },
          body,
        }),
      ),
    );
  };

  return (
    <FormDialog
      open={target !== null}
      title={existing === null ? t('addModifier') : t('editModifier')}
      formId="modifier-form"
      busy={form.busy}
      failure={form.failure}
      formError={fieldError('')}
      onClose={close}
      onSubmit={submit}
    >
      <div key={existing?.id ?? 'new'} className="tf-stack">
        <TextField
          label={t('modifierName')}
          name="nameHr"
          defaultValue={existing?.name.hr ?? ''}
          required
          error={fieldError('name.hr') ?? fieldError('name')}
        />
        <TextField
          label={t('priceDelta', { currency })}
          name="priceDelta"
          inputMode="decimal"
          defaultValue={existing === null ? '0,00' : priceInput(existing.priceDeltaGross)}
          error={fieldError('priceDeltaGross')}
        />
        <TextField
          label={t('sortOrder')}
          name="sortOrder"
          inputMode="numeric"
          defaultValue={String(existing?.sortOrder ?? 0)}
          error={fieldError('sortOrder')}
        />
        <Checkbox name="active" label={t('visible')} defaultChecked={existing?.active ?? true} />
        <Checkbox
          name="available"
          label={t('available')}
          defaultChecked={existing?.available ?? true}
        />
      </div>
    </FormDialog>
  );
}

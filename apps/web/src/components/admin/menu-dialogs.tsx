'use client';

import { IMAGE_UPLOAD } from '@tableflow/shared';
import { Alert, Button, Dialog, TextAreaField, TextField } from '@tableflow/ui';
import {
  createCategorySchema,
  createModifierGroupSchema,
  createModifierSchema,
  createProductSchema,
  productBasePriceSchema,
  updateCategorySchema,
  updateModifierGroupSchema,
  updateModifierSchema,
  updateProductSchema,
} from '@tableflow/validation';
import { useLocale, useTranslations } from 'next-intl';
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
import { readBasePrice } from '../../lib/admin/base-price.ts';
import { parsePrice, priceInput } from '../../lib/admin/money-input.ts';
import { imageProblem, uploadImage } from '../../lib/admin/upload-image.ts';
import { apiUrl } from '../../lib/admin/urls.ts';
import { formText } from '../../lib/form.ts';
import { toLocale } from '../../i18n/locales.ts';
import { useErrorText } from '../error-text.tsx';
import { useAdmin } from './admin-context.tsx';
import { BasePriceFields } from './base-price-fields.tsx';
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

// ---- categories --------------------------------------------------------------

export function CategoryDialog({
  category,
  onClose,
  onSaved,
  onConflict,
}: Callbacks & { readonly category: CategoryView | 'new' | null }) {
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
  onClose,
  onSaved,
  onConflict,
}: Callbacks & {
  readonly target: { readonly product: ProductView | null; readonly categoryId: string } | null;
  readonly menu: StaffMenu;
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
  onClose,
  onSaved,
  onConflict,
}: Callbacks & {
  readonly open: boolean;
  readonly existing: ProductView | null;
  readonly categoryId: string;
  readonly menu: StaffMenu;
}) {
  const t = useTranslations('admin.menu');
  const tb = useTranslations('admin.basePrice');
  const errorText = useErrorText();
  const locale = toLocale(useLocale());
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
    const basePrice = readBasePrice(formText(data, 'basePrice'), formText(data, 'basePriceDate'));
    if (!basePrice.ok) {
      form.setErrors(basePrice.errors);
      return;
    }
    const descriptionHr = textOrNull(formText(data, 'descriptionHr'));
    if (descriptionHr === null && textOrNull(formText(data, 'descriptionEn')) !== null) {
      // Croatian is what everyone falls back to: an English text needs it.
      form.setErrors({ 'description.hr': 'required' });
      return;
    }
    const value = {
      categoryId: formText(data, 'categoryId'),
      name: withLocales(
        existing?.name ?? null,
        formText(data, 'nameHr'),
        textOrNull(formText(data, 'nameEn')),
      ),
      description:
        descriptionHr === null
          ? null
          : withLocales(
              existing?.description ?? null,
              descriptionHr,
              textOrNull(formText(data, 'descriptionEn')),
            ),
      priceGross: price,
      // Left empty on a new product: the server fills it in when it should (A-225).
      ...(existing === null && basePrice.value.basePriceGross === null ? {} : basePrice.value),
      imageId: image?.id ?? null,
      active: checked(data, 'active'),
      available: checked(data, 'available'),
      sortOrder: integerOrNull(formText(data, 'sortOrder')) ?? 0,
      modifierGroupIds: [...groupIds],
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
      <TextAreaField
        label={t('descriptionEn')}
        name="descriptionEn"
        lang="en"
        defaultValue={existing?.description?.en ?? ''}
        error={fieldError('description.en')}
      />
      <TextField
        label={t('price', { currency: menu.currency })}
        name="price"
        inputMode="decimal"
        defaultValue={existing === null ? '' : priceInput(existing.priceGross, locale)}
        required
        error={fieldError('priceGross')}
      />
      <BasePriceFields
        product={existing}
        referenceDate={menu.basePriceReferenceDate}
        hint={existing === null ? tb('hintNew') : tb('hint')}
        fieldError={fieldError}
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

/** Only the base price and its date (A-225): the owner's, who has no form of the whole product. */
export function BasePriceDialog({
  product,
  referenceDate,
  onClose,
  onSaved,
  onConflict,
}: Callbacks & { readonly product: ProductView | null; readonly referenceDate: string }) {
  const tb = useTranslations('admin.basePrice');
  const { venueId } = useAdmin();
  const form = useSubmit(onSaved, onConflict);
  const fieldError = useFieldError(form.errors);

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (product === null) return;
    const data = new FormData(event.currentTarget);
    const read = readBasePrice(formText(data, 'basePrice'), formText(data, 'basePriceDate'));
    if (!read.ok) {
      form.setErrors(read.errors);
      return;
    }
    void form.submit(check(productBasePriceSchema, read.value), (body) =>
      call(
        api().PUT('/api/v1/venues/{venueId}/products/{productId}/base-price', {
          params: {
            path: { venueId, productId: product.id },
            header: { 'If-Match': ifMatch(product.version) },
          },
          body,
        }),
      ),
    );
  };

  return (
    <FormDialog
      open={product !== null}
      title={product === null ? tb('title') : tb('priceOf', { name: product.name.hr })}
      formId="base-price-form"
      busy={form.busy}
      failure={form.failure}
      formError={fieldError('')}
      onClose={() => {
        form.reset();
        onClose();
      }}
      onSubmit={submit}
    >
      <div key={product?.id ?? 'closed'}>
        <BasePriceFields
          product={product}
          referenceDate={referenceDate}
          hint={tb('hint')}
          fieldError={fieldError}
        />
      </div>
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
      name: withLocales(
        existing?.name ?? null,
        formText(data, 'nameHr'),
        textOrNull(formText(data, 'nameEn')),
      ),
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
          label={t('groupNameEn')}
          name="nameEn"
          lang="en"
          defaultValue={existing?.name.en ?? ''}
          error={fieldError('name.en')}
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
  const locale = toLocale(useLocale());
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
      name: withLocales(
        existing?.name ?? null,
        formText(data, 'nameHr'),
        textOrNull(formText(data, 'nameEn')),
      ),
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
          label={t('modifierNameEn')}
          name="nameEn"
          lang="en"
          defaultValue={existing?.name.en ?? ''}
          error={fieldError('name.en')}
        />
        <TextField
          label={t('priceDelta', { currency })}
          name="priceDelta"
          inputMode="decimal"
          defaultValue={priceInput(existing?.priceDeltaGross ?? 0, locale)}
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

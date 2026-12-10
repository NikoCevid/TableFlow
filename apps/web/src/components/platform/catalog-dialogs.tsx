'use client';

import { ApiError } from '@tableflow/api-client';
import { IMAGE_UPLOAD } from '@tableflow/shared';
import { Alert, Button, Dialog, TextAreaField, TextField } from '@tableflow/ui';
import {
  createCatalogCategorySchema,
  createCatalogItemSchema,
  updateCatalogCategorySchema,
  updateCatalogItemSchema,
} from '@tableflow/validation';
import { useTranslations } from 'next-intl';
import { type ChangeEvent, type ReactNode, type SubmitEvent, useRef, useState } from 'react';
import { type CatalogCategory, type CatalogItem, api, call, ifMatch } from '../../lib/api.ts';
import {
  type FieldErrors,
  apiFieldErrors,
  changedFields,
  check,
  textOrNull,
} from '../../lib/admin/form.ts';
import { imageProblem } from '../../lib/admin/upload-image.ts';
import { apiUrl } from '../../lib/admin/urls.ts';
import { formText } from '../../lib/form.ts';
import { newId, uploadCatalogImage } from '../../lib/platform/catalog.ts';
import { RightsCheck } from '../admin/rights-check.tsx';
import { useFieldError } from '../admin/use-field-error.ts';
import { useErrorText } from '../error-text.tsx';

type I18n = CatalogItem['name'];

/** The languages of a name or description from a form: Croatian required, the rest when written. */
function textsFrom(
  data: FormData,
  prefix: string,
  locales: readonly ('hr' | 'en' | 'de' | 'it')[],
): I18n | null {
  const out: Record<string, string> = {};
  for (const locale of locales) {
    const value = textOrNull(formText(data, `${prefix}${locale}`));
    if (value !== null) out[locale] = value;
  }
  return Object.keys(out).length === 0 ? null : (out as I18n);
}

/** Sending a form: field errors from the shared schema or the server, a name taken, a stale copy. */
function useCatalogSubmit(onSaved: () => void, onConflict: () => void) {
  const [errors, setErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const reset = () => {
    setErrors({});
    setFailure(null);
  };
  const submit = async <T,>(
    checked: { ok: true; data: T } | { ok: false; errors: FieldErrors },
    send: (data: T) => Promise<unknown>,
  ) => {
    if (!checked.ok) {
      setErrors(checked.errors);
      return;
    }
    reset();
    setBusy(true);
    try {
      await send(checked.data);
      onSaved();
    } catch (error) {
      if (error instanceof ApiError && error.code === 'VERSION_CONFLICT') {
        onConflict();
        return;
      }
      if (error instanceof ApiError && error.details.reason === 'name_taken') {
        setErrors({ 'name.hr': 'name_taken' });
        return;
      }
      setErrors(apiFieldErrors(error) ?? {});
      setFailure(error);
    } finally {
      setBusy(false);
    }
  };
  return { errors, busy, failure, reset, submit };
}

function CatalogFormDialog({
  open,
  title,
  formId,
  busy,
  disabled = false,
  failure,
  nameTaken,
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
  readonly nameTaken: boolean;
  readonly onClose: () => void;
  readonly onSubmit: (event: SubmitEvent<HTMLFormElement>) => void;
  readonly children: ReactNode;
}) {
  const t = useTranslations();
  const errorText = useErrorText();
  return (
    <Dialog
      open={open}
      title={title}
      onClose={onClose}
      actions={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" form={formId} busy={busy} disabled={disabled}>
            {t('common.save')}
          </Button>
        </>
      }
    >
      <form id={formId} className="tf-stack" onSubmit={onSubmit} noValidate>
        {children}
        {nameTaken ? (
          <Alert tone="warning" live="alert">
            {t('platform.catalog.nameTaken')}
          </Alert>
        ) : null}
        {failure === null ? null : (
          <Alert tone="danger" live="alert">
            {errorText(failure)}
          </Alert>
        )}
      </form>
    </Dialog>
  );
}

interface Callbacks {
  /** "Ispravi" (A-218): the proposed English name, filled in and still to be saved. */
  readonly proposedEn?: string | undefined;
  readonly onClose: () => void;
  readonly onSaved: () => void;
  readonly onConflict: () => void;
}

// ---- categories --------------------------------------------------------------------

export function CatalogCategoryDialog({
  category,
  ...callbacks
}: Callbacks & { readonly category: CatalogCategory | 'new' | null }) {
  return (
    <CategoryForm
      key={category === null ? 'closed' : category === 'new' ? 'new' : category.id}
      open={category !== null}
      existing={category === 'new' ? null : category}
      {...callbacks}
    />
  );
}

function CategoryForm({
  open,
  existing,
  proposedEn,
  onClose,
  onSaved,
  onConflict,
}: Callbacks & { readonly open: boolean; readonly existing: CatalogCategory | null }) {
  const t = useTranslations('platform.catalog');
  const form = useCatalogSubmit(onSaved, onConflict);
  const fieldError = useFieldError(form.errors);
  // Chosen once: sent again (a lost answer, a second click) it is the same category.
  const [id] = useState(newId);
  const close = () => {
    form.reset();
    onClose();
  };
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const name = textsFrom(data, 'name-', ['hr', 'en', 'de', 'it']);
    if (existing === null) {
      void form.submit(check(createCatalogCategorySchema, { id, name }), (body) =>
        call(api().POST('/api/v1/platform/catalog/categories', { body })),
      );
      return;
    }
    void form.submit(
      check(updateCatalogCategorySchema, changedFields(existing, { name })),
      (body) =>
        call(
          api().PATCH('/api/v1/platform/catalog/categories/{categoryId}', {
            params: {
              path: { categoryId: existing.id },
              header: { 'If-Match': ifMatch(existing.version) },
            },
            body,
          }),
        ),
    );
  };
  return (
    <CatalogFormDialog
      open={open}
      title={existing === null ? t('newCategory') : t('editCategory')}
      formId="catalog-category-form"
      busy={form.busy}
      failure={form.failure}
      nameTaken={form.errors['name.hr'] === 'name_taken'}
      onClose={close}
      onSubmit={submit}
    >
      <NameFields
        existing={existing?.name ?? null}
        proposedEn={proposedEn}
        fieldError={fieldError}
      />
    </CatalogFormDialog>
  );
}

function NameFields({
  existing,
  proposedEn,
  fieldError,
}: {
  readonly existing: I18n | null;
  readonly proposedEn: string | undefined;
  readonly fieldError: (field: string) => string | undefined;
}) {
  const t = useTranslations('platform.catalog');
  const nameError = (field: string) => {
    const error = fieldError(field);
    return error === undefined || error.includes('name_taken') ? undefined : error;
  };
  return (
    <>
      <TextField
        label={t('name')}
        name="name-hr"
        defaultValue={existing?.hr ?? ''}
        required
        error={nameError('name.hr') ?? nameError('name')}
      />
      <TextField
        label={t('nameEn')}
        name="name-en"
        defaultValue={existing?.en ?? proposedEn ?? ''}
      />
      <TextField label={t('nameDe')} name="name-de" defaultValue={existing?.de ?? ''} />
      <TextField label={t('nameIt')} name="name-it" defaultValue={existing?.it ?? ''} />
    </>
  );
}

// ---- items -------------------------------------------------------------------------

export function CatalogItemDialog({
  item,
  categories,
  ...callbacks
}: Callbacks & {
  readonly item: CatalogItem | 'new' | null;
  readonly categories: readonly CatalogCategory[];
}) {
  return (
    <ItemForm
      key={item === null ? 'closed' : item === 'new' ? 'new' : item.id}
      open={item !== null}
      existing={item === 'new' ? null : item}
      categories={categories}
      {...callbacks}
    />
  );
}

function ItemForm({
  open,
  existing,
  categories,
  proposedEn,
  onClose,
  onSaved,
  onConflict,
}: Callbacks & {
  readonly open: boolean;
  readonly existing: CatalogItem | null;
  readonly categories: readonly CatalogCategory[];
}) {
  const t = useTranslations('platform.catalog');
  const tm = useTranslations('admin.menu');
  const errorText = useErrorText();
  const form = useCatalogSubmit(onSaved, onConflict);
  const fieldError = useFieldError(form.errors);
  const [id] = useState(newId);
  const initialImage = existing?.imageId ?? null;
  const [image, setImage] = useState<{ id: string; path: string | null } | null>(
    initialImage === null ? null : { id: initialImage, path: existing?.imagePath ?? null },
  );
  const [rights, setRights] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [confirmMissing, setConfirmMissing] = useState(false);
  const confirmBox = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [imageError, setImageError] = useState<string | null>(null);

  const close = () => {
    form.reset();
    setImageError(null);
    setConfirmed(false);
    setConfirmMissing(false);
    onClose();
  };

  const pickImage = (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    if (file === undefined) return;
    setImageError(null);
    if (rights.trim().length < 3) {
      setImageError(t('rightsRequired'));
      return;
    }
    if (!confirmed) {
      setConfirmMissing(true);
      confirmBox.current?.focus();
      return;
    }
    const problem = imageProblem(file);
    if (problem !== null) {
      setImageError(problem === 'type' ? tm('imageType') : tm('imageSize'));
      return;
    }
    setUploading(true);
    uploadCatalogImage(file, rights.trim()).then(
      (done) => {
        setImage({ id: done.id, path: done.contentPath });
        setConfirmed(false);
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
    const value = {
      categoryId: formText(data, 'categoryId'),
      name: textsFrom(data, 'name-', ['hr', 'en', 'de', 'it']),
      description: textsFrom(data, 'description-', ['hr', 'en']),
      imageId: image?.id ?? null,
    };
    if (existing === null) {
      void form.submit(check(createCatalogItemSchema, { id, ...value }), (body) =>
        call(api().POST('/api/v1/platform/catalog/items', { body })),
      );
      return;
    }
    void form.submit(check(updateCatalogItemSchema, changedFields(existing, value)), (body) =>
      call(
        api().PATCH('/api/v1/platform/catalog/items/{itemId}', {
          params: {
            path: { itemId: existing.id },
            header: { 'If-Match': ifMatch(existing.version) },
          },
          body,
        }),
      ),
    );
  };

  return (
    <CatalogFormDialog
      open={open}
      title={existing === null ? t('newItem') : t('editItem')}
      formId="catalog-item-form"
      busy={form.busy}
      disabled={uploading}
      failure={form.failure}
      nameTaken={form.errors['name.hr'] === 'name_taken'}
      onClose={close}
      onSubmit={submit}
    >
      <label className="tf-field">
        <span className="tf-field__label">{t('category')}</span>
        <select
          className="tf-select"
          name="categoryId"
          defaultValue={existing?.categoryId ?? categories[0]?.id ?? ''}
        >
          {categories.map((category) => (
            <option key={category.id} value={category.id}>
              {category.name.hr}
            </option>
          ))}
        </select>
      </label>
      <NameFields
        existing={existing?.name ?? null}
        proposedEn={proposedEn}
        fieldError={fieldError}
      />
      <TextAreaField
        label={t('description')}
        name="description-hr"
        defaultValue={existing?.description?.hr ?? ''}
        error={fieldError('description.hr') ?? fieldError('description')}
      />
      <TextAreaField
        label={t('descriptionEn')}
        name="description-en"
        defaultValue={existing?.description?.en ?? ''}
      />
      <fieldset className="tf-stack">
        <legend>{t('image')}</legend>
        {image === null ? (
          <p className="muted">{tm('noImage')}</p>
        ) : image.path === null ? null : (
          <img className="thumb" src={apiUrl(image.path)} alt="" />
        )}
        <TextField
          label={t('rightsNote')}
          hint={t('rightsHint')}
          name="rightsNote"
          value={rights}
          onChange={(event) => {
            setRights(event.currentTarget.value);
          }}
        />
        <RightsCheck
          checked={confirmed}
          missing={confirmMissing}
          inputRef={confirmBox}
          onChange={(value) => {
            setConfirmed(value);
            setConfirmMissing(false);
          }}
        />
        <label className="tf-field">
          <span className="tf-field__label">{t('uploadImage')}</span>
          <span className="tf-field__hint">{tm('imageHint')}</span>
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
    </CatalogFormDialog>
  );
}

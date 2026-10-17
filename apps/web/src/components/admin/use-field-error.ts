'use client';

import { useTranslations } from 'next-intl';
import type { FieldErrors } from '../../lib/admin/form.ts';

/** The translated error of one field (undefined: no error). */
export function useFieldError(errors: FieldErrors): (field: string) => string | undefined {
  const t = useTranslations('validation');
  return (field) => {
    const code = errors[field];
    return code === undefined ? undefined : t(code);
  };
}

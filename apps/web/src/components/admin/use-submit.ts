'use client';

import { ApiError } from '@tableflow/api-client';
import { useState } from 'react';
import { type Checked, type FieldErrors, apiFieldErrors } from '../../lib/admin/form.ts';

/**
 * The submit cycle of an admin form: check with the shared schema, send,
 * show field errors from either side. A VERSION_CONFLICT (someone else changed
 * the item meanwhile) is handed to `onConflict`, which reloads and explains.
 */
export function useSubmit(onDone: () => void, onConflict: () => void) {
  const [errors, setErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);

  const reset = () => {
    setErrors({});
    setFailure(null);
  };

  const submit = async <T>(checked: Checked<T>, send: (data: T) => Promise<unknown>) => {
    if (!checked.ok) {
      setErrors(checked.errors);
      return;
    }
    reset();
    setBusy(true);
    try {
      await send(checked.data);
      onDone();
    } catch (error) {
      if (error instanceof ApiError && error.code === 'VERSION_CONFLICT') {
        onConflict();
        return;
      }
      setErrors(apiFieldErrors(error) ?? {});
      setFailure(error);
    } finally {
      setBusy(false);
    }
  };

  return { errors, setErrors, busy, failure, reset, submit };
}

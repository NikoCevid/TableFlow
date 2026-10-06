import type { PipeTransform } from '@nestjs/common';
import type { ZodTypeAny, z } from 'zod';

/**
 * Validates and normalises a request body, query or params object with a Zod
 * schema. A failure throws the ZodError, which the exception filter answers as
 * VALIDATION_FAILED (422) with paths and message keys, never values.
 *
 *   @Body(new ZodPipe(loginSchema)) body: LoginInput
 */
export class ZodPipe<S extends ZodTypeAny> implements PipeTransform<unknown, z.output<S>> {
  constructor(readonly schema: S) {}

  transform(value: unknown): z.output<S> {
    return this.schema.parse(value) as z.output<S>;
  }
}

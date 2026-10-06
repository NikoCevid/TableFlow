import type { PipeTransform } from '@nestjs/common';
import { AppError } from '../errors/app-error.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Path ids are UUIDs. Anything else cannot exist, so it is answered exactly
 * like an unknown id (404) and never reaches a query.
 */
export class UuidParamPipe implements PipeTransform<unknown, string> {
  transform(value: unknown): string {
    if (typeof value !== 'string' || !UUID.test(value)) throw new AppError('NOT_FOUND');
    return value;
  }
}

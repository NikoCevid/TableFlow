import { Body, Controller, HttpCode, Inject, Post } from '@nestjs/common';
import type { ErrorReporter } from '@tableflow/shared/error-reporting';
import { type ClientErrorInput, clientErrorSchema } from '@tableflow/validation';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import { Public } from '../../common/security/policies.ts';
import { RateLimit } from '../../common/security/rate-limit.decorator.ts';
import { ERROR_REPORTER } from '../../common/tokens.ts';
import { ApiDoc } from '../../openapi/api-doc.decorator.ts';

/**
 * Errors of the web app in somebody's browser (A-217). They pass through here
 * instead of going to the error tracker directly, so that a guest's browser
 * contacts nobody but us, their IP address reaches nobody else, and the same
 * redaction applies as to the server's own errors.
 *
 * Nothing is stored. Without SENTRY_DSN the report ends here.
 */
@Controller('client-errors')
export class ClientErrorsController {
  constructor(@Inject(ERROR_REPORTER) private readonly errors: ErrorReporter) {}

  @Post()
  @HttpCode(204)
  @Public()
  @RateLimit({ rule: 'clientErrorPerIp', by: 'ip', onLimiterFailure: 'closed' })
  @ApiDoc({
    tag: 'health',
    summary: 'An error of the web app in the browser, for the error tracker (A-217)',
    body: clientErrorSchema,
    status: 204,
  })
  report(@Body(new ZodPipe(clientErrorSchema)) body: ClientErrorInput): void {
    const error = new Error(body.message);
    error.name = body.name;
    error.stack = body.stack ?? '';
    this.errors.report(error, {
      service: 'tableflow-web',
      kind: 'browser_error',
      route: body.page,
    });
  }
}

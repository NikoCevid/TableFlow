import { Body, Controller, Get, Headers, Inject, Param, Post, Res } from '@nestjs/common';
import {
  type CreateOrderInput,
  createOrderSchema,
  idempotencyKeySchema,
  guestOrderListSchema,
  guestOrderViewSchema,
} from '@tableflow/validation';
import type { Response } from 'express';
import { AppError } from '../../common/errors/app-error.ts';
import type { GuestPrincipal, RequestMeta } from '../../common/http/request-context.ts';
import { UuidParamPipe } from '../../common/http/uuid-param.pipe.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import { CurrentGuest, GuestOnly, Meta } from '../../common/security/policies.ts';
import { RateLimit } from '../../common/security/rate-limit.decorator.ts';
import { METRICS } from '../../common/tokens.ts';
import type { ApiMetrics } from '../../infra/metrics/metrics.ts';
import { ApiDoc } from '../../openapi/api-doc.decorator.ts';
import { GuestOrdersService } from './guest-orders.service.ts';
import type { GuestOrderView } from './order-views.ts';

/** Response header of an answer that repeats an earlier identical request. */
export const IDEMPOTENT_REPLAY_HEADER = 'Idempotent-Replayed';

function requireIdempotencyKey(header: unknown): string {
  const parsed = idempotencyKeySchema.safeParse(header);
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', {
      details: {
        issues: [
          {
            path: 'headers.idempotency-key',
            message: typeof header === 'string' && header !== '' ? 'invalid' : 'required',
          },
        ],
      },
    });
  }
  return parsed.data;
}

const READ_LIMITS = [
  { rule: 'guestReadPerSession', by: 'guest', onLimiterFailure: 'closed' },
  { rule: 'guestReadPerIp', by: 'ip', onLimiterFailure: 'closed' },
] as const;

/**
 * A guest's own orders. The venue, the table and the session come from the
 * guest cookie; a guest never names any of them, and never sees another
 * guest's order.
 */
@Controller('guest/orders')
export class GuestOrdersController {
  constructor(
    @Inject(GuestOrdersService) private readonly orders: GuestOrdersService,
    @Inject(METRICS) private readonly metrics: ApiMetrics,
  ) {}

  @Post()
  @GuestOnly()
  @RateLimit(
    { rule: 'guestOrderCreatePerSession', by: 'guest', onLimiterFailure: 'closed' },
    { rule: 'guestOrderCreatePerIp', by: 'ip', onLimiterFailure: 'closed' },
  )
  @ApiDoc({
    idempotencyKey: true,
    tag: 'guest',
    summary:
      'Place an order (requires Idempotency-Key). The server prices it; expectedTotal is the total the guest agreed to. Not a receipt.',
    body: createOrderSchema,
    status: 201,
    response: guestOrderViewSchema,
    errors: [
      'UNAUTHENTICATED',
      'SESSION_EXPIRED',
      'VALIDATION_FAILED',
      'ORDERING_PAUSED',
      'PRODUCT_UNAVAILABLE',
      'PRICE_CHANGED',
      'IDEMPOTENCY_CONFLICT',
      'CONFLICT',
      'RATE_LIMITED',
    ],
  })
  async place(
    @CurrentGuest() guest: GuestPrincipal,
    @Headers('idempotency-key') idempotencyKey: unknown,
    @Body(new ZodPipe(createOrderSchema)) body: CreateOrderInput,
    @Meta() meta: RequestMeta,
    @Res() res: Response,
  ): Promise<void> {
    const key = requireIdempotencyKey(idempotencyKey);
    let placed: Awaited<ReturnType<GuestOrdersService['place']>>;
    try {
      placed = await this.orders.place(guest, body, key, meta);
    } catch (error) {
      this.metrics.orderCreateFailures.inc({
        code: error instanceof AppError ? error.code : 'INTERNAL_ERROR',
      });
      throw error;
    }
    if (!placed.replayed && placed.status === 201) this.metrics.ordersCreated.inc();
    if (placed.replayed) res.setHeader(IDEMPOTENT_REPLAY_HEADER, 'true');
    res.status(placed.status).json(placed.body);
  }

  @Get()
  @GuestOnly()
  @RateLimit(...READ_LIMITS)
  @ApiDoc({
    tag: 'guest',
    summary: 'The orders of this guest session, newest first',
    response: guestOrderListSchema,
    errors: ['UNAUTHENTICATED', 'SESSION_EXPIRED', 'RATE_LIMITED'],
  })
  list(@CurrentGuest() guest: GuestPrincipal): Promise<GuestOrderView[]> {
    return this.orders.list(guest);
  }

  @Get(':orderId')
  @GuestOnly()
  @RateLimit(...READ_LIMITS)
  @ApiDoc({
    tag: 'guest',
    summary: 'One order of this guest session (for following its status)',
    response: guestOrderViewSchema,
    errors: ['UNAUTHENTICATED', 'SESSION_EXPIRED', 'NOT_FOUND', 'RATE_LIMITED'],
  })
  get(
    @CurrentGuest() guest: GuestPrincipal,
    @Param('orderId', new UuidParamPipe()) orderId: string,
  ): Promise<GuestOrderView> {
    return this.orders.get(guest, orderId);
  }
}

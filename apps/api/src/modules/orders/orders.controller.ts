import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import {
  type ListOrdersQuery,
  listOrdersQuerySchema,
  orderChangeSchema,
  orderNotesRedactionSchema,
  orderPageSchema,
  staffOrderViewSchema,
  type TransitionOrderInput,
  transitionOrderSchema,
} from '@tableflow/validation';
import type { Response } from 'express';
import { requireIfMatchVersion, versionEtag } from '../../common/http/etag.ts';
import type { RequestMeta, StaffPrincipal } from '../../common/http/request-context.ts';
import { UuidParamPipe } from '../../common/http/uuid-param.pipe.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import { CurrentPrincipal, Meta, RequirePermission } from '../../common/security/policies.ts';
import { RateLimit } from '../../common/security/rate-limit.decorator.ts';
import { METRICS } from '../../common/tokens.ts';
import type { ApiMetrics } from '../../infra/metrics/metrics.ts';
import { ApiDoc } from '../../openapi/api-doc.decorator.ts';
import type { StaffOrderView } from './order-views.ts';
import {
  type OrderChange,
  type OrderNotesRedaction,
  type OrderPage,
  OrdersService,
} from './orders.service.ts';

const WRITE_LIMIT = { rule: 'orderWritePerUser', by: 'user', onLimiterFailure: 'open' } as const;

/**
 * Orders for staff: every role reads them (`order.read`) and moves them on
 * (`order.transition`), within what its role may do. Changes need `If-Match`
 * with the order's version.
 */
@Controller('venues/:venueId/orders')
export class OrdersController {
  constructor(
    @Inject(OrdersService) private readonly orders: OrdersService,
    @Inject(METRICS) private readonly metrics: ApiMetrics,
  ) {}

  @Get()
  @RequirePermission('order.read')
  @ApiDoc({
    tag: 'orders',
    summary:
      "Orders of the venue, newest first. Filters: status (comma-separated), active, businessDate, tableId; or board=true alone for the waiters' board.",
    query: listOrdersQuerySchema,
    response: orderPageSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED'],
  })
  list(
    @CurrentPrincipal() principal: StaffPrincipal,
    @Query(new ZodPipe(listOrdersQuerySchema)) query: ListOrdersQuery,
  ): Promise<OrderPage> {
    return this.orders.list(principal, query);
  }

  @Get(':orderId')
  @RequirePermission('order.read')
  @ApiDoc({
    tag: 'orders',
    summary: 'One order with its status history and the transitions the current user may make',
    response: staffOrderViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN'],
  })
  async get(
    @CurrentPrincipal() principal: StaffPrincipal,
    @Param('orderId', new UuidParamPipe()) orderId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StaffOrderView> {
    const order = await this.orders.get(principal, orderId);
    res.setHeader('ETag', versionEtag(order.version));
    return order;
  }

  @Post(':orderId/transitions')
  @HttpCode(200)
  @RequirePermission('order.transition')
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    ifMatch: true,
    tag: 'orders',
    summary:
      'Move an order to another status (one of allowedTransitions). Requires If-Match. Already there: changed=false.',
    body: transitionOrderSchema,
    response: orderChangeSchema,
    errors: [
      'NOT_FOUND',
      'FORBIDDEN',
      'VALIDATION_FAILED',
      'VERSION_CONFLICT',
      'INVALID_TRANSITION',
      'RATE_LIMITED',
    ],
  })
  async transition(
    @CurrentPrincipal() principal: StaffPrincipal,
    @Param('orderId', new UuidParamPipe()) orderId: string,
    @Headers('if-match') ifMatch: unknown,
    @Body(new ZodPipe(transitionOrderSchema)) body: TransitionOrderInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<OrderChange> {
    const change = await this.orders.transition(
      principal,
      orderId,
      body,
      requireIfMatchVersion(ifMatch),
      meta,
    );
    res.setHeader('ETag', versionEtag(change.order.version));
    if (change.changed) this.metrics.orderTransitions.inc({ to: body.to });
    return change;
  }

  @Post(':orderId/notes/redact')
  @HttpCode(200)
  @RequirePermission('order.notes.redact')
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    tag: 'orders',
    summary:
      "Remove every note of the order (the guest's and each line's) on the guest's request, in any status. Not a status change: no If-Match, the version stays. Repeated: redacted=0.",
    response: orderNotesRedactionSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'RATE_LIMITED'],
  })
  redactNotes(
    @CurrentPrincipal() principal: StaffPrincipal,
    @Param('orderId', new UuidParamPipe()) orderId: string,
    @Meta() meta: RequestMeta,
  ): Promise<OrderNotesRedaction> {
    return this.orders.redactNotes(principal, orderId, meta);
  }

  @Post(':orderId/acknowledge')
  @HttpCode(200)
  @RequirePermission('order.transition')
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    ifMatch: true,
    tag: 'orders',
    summary:
      'Mark an order the venue accepted by itself (AUTO) as seen by staff. Requires If-Match.',
    response: orderChangeSchema,
    errors: [
      'NOT_FOUND',
      'FORBIDDEN',
      'VALIDATION_FAILED',
      'VERSION_CONFLICT',
      'INVALID_TRANSITION',
      'RATE_LIMITED',
    ],
  })
  async acknowledge(
    @CurrentPrincipal() principal: StaffPrincipal,
    @Param('orderId', new UuidParamPipe()) orderId: string,
    @Headers('if-match') ifMatch: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<OrderChange> {
    const change = await this.orders.acknowledge(
      principal,
      orderId,
      requireIfMatchVersion(ifMatch),
    );
    res.setHeader('ETag', versionEtag(change.order.version));
    return change;
  }
}

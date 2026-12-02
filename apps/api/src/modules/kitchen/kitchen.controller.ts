import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Post, Res } from '@nestjs/common';
import {
  type KitchenTransitionInput,
  kitchenOrderChangeSchema,
  kitchenOrderListSchema,
  kitchenOrderViewSchema,
  kitchenTransitionSchema,
} from '@tableflow/validation';
import type { Response } from 'express';
import { requireIfMatchVersion, versionEtag } from '../../common/http/etag.ts';
import type { RequestMeta } from '../../common/http/request-context.ts';
import { UuidParamPipe } from '../../common/http/uuid-param.pipe.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import {
  AllowDevice,
  CurrentKitchenActor,
  type KitchenActor,
  Meta,
  RequirePermission,
} from '../../common/security/policies.ts';
import { RateLimit } from '../../common/security/rate-limit.decorator.ts';
import { ApiDoc } from '../../openapi/api-doc.decorator.ts';
import { type KitchenOrderView, KitchenService } from './kitchen.service.ts';

/**
 * The kitchen screen (A-205 phases 2d and 2e): a member with `order.read`, or
 * a paired kitchen device of the venue (@AllowDevice). Its steps are the
 * kitchen's two, on kitchen orders of the screen's station.
 */
@Controller('venues/:venueId/kitchen')
export class KitchenController {
  constructor(@Inject(KitchenService) private readonly kitchen: KitchenService) {}

  @Get('orders')
  @RequirePermission('order.read')
  @AllowDevice()
  @ApiDoc({
    tag: 'orders',
    summary:
      'The kitchen screen: accepted, unfinished kitchen orders with only their kitchen lines, the oldest acceptance first. 409 feature_disabled without the kitchen flow.',
    response: kitchenOrderListSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'CONFLICT'],
  })
  list(@CurrentKitchenActor() actor: KitchenActor): Promise<{ items: KitchenOrderView[] }> {
    return this.kitchen.list(actor);
  }

  @Get('orders/:orderId')
  @RequirePermission('order.read')
  @AllowDevice()
  @ApiDoc({
    tag: 'orders',
    summary:
      'One kitchen order as the kitchen screen shows it, in any status; 404 for any other order.',
    response: kitchenOrderViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'CONFLICT'],
  })
  async get(
    @CurrentKitchenActor() actor: KitchenActor,
    @Param('orderId', new UuidParamPipe()) orderId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<KitchenOrderView> {
    const order = await this.kitchen.get(actor, orderId);
    res.setHeader('ETag', versionEtag(order.version));
    return order;
  }

  @Post('orders/:orderId/transitions')
  @HttpCode(200)
  @RequirePermission('order.transition')
  @AllowDevice()
  @RateLimit(
    { rule: 'orderWritePerUser', by: 'user', onLimiterFailure: 'open' },
    { rule: 'deviceWritePerDevice', by: 'device', onLimiterFailure: 'open' },
  )
  @ApiDoc({
    ifMatch: true,
    tag: 'orders',
    summary:
      "The kitchen's step from the kitchen screen: IN_PREPARATION or READY, on a kitchen order of the station. Requires If-Match. Already there: changed=false.",
    body: kitchenTransitionSchema,
    response: kitchenOrderChangeSchema,
    errors: [
      'NOT_FOUND',
      'FORBIDDEN',
      'VALIDATION_FAILED',
      'VERSION_CONFLICT',
      'INVALID_TRANSITION',
      'CONFLICT',
      'RATE_LIMITED',
    ],
  })
  async transition(
    @CurrentKitchenActor() actor: KitchenActor,
    @Param('orderId', new UuidParamPipe()) orderId: string,
    @Headers('if-match') ifMatch: unknown,
    @Body(new ZodPipe(kitchenTransitionSchema)) body: KitchenTransitionInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ order: KitchenOrderView; changed: boolean }> {
    const change = await this.kitchen.transition(
      actor,
      orderId,
      body.to,
      requireIfMatchVersion(ifMatch),
      meta,
    );
    res.setHeader('ETag', versionEtag(change.order.version));
    return change;
  }
}

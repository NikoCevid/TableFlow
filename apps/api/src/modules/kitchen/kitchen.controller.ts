import { Controller, Get, Inject, Param, Res } from '@nestjs/common';
import { kitchenOrderListSchema, kitchenOrderViewSchema } from '@tableflow/validation';
import type { Response } from 'express';
import { versionEtag } from '../../common/http/etag.ts';
import type { StaffPrincipal } from '../../common/http/request-context.ts';
import { UuidParamPipe } from '../../common/http/uuid-param.pipe.ts';
import { CurrentPrincipal, RequirePermission } from '../../common/security/policies.ts';
import { ApiDoc } from '../../openapi/api-doc.decorator.ts';
import { type KitchenOrderView, KitchenService } from './kitchen.service.ts';

/**
 * The kitchen screen (A-205 phase 2d): read with `order.read`, like the board.
 * Its steps are the orders' transitions (`POST .../orders/:orderId/transitions`).
 */
@Controller('venues/:venueId/kitchen')
export class KitchenController {
  constructor(@Inject(KitchenService) private readonly kitchen: KitchenService) {}

  @Get('orders')
  @RequirePermission('order.read')
  @ApiDoc({
    tag: 'orders',
    summary:
      'The kitchen screen: accepted, unfinished kitchen orders with only their kitchen lines, the oldest acceptance first. 409 feature_disabled without the kitchen flow.',
    response: kitchenOrderListSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'CONFLICT'],
  })
  list(@CurrentPrincipal() principal: StaffPrincipal): Promise<{ items: KitchenOrderView[] }> {
    return this.kitchen.list(principal);
  }

  @Get('orders/:orderId')
  @RequirePermission('order.read')
  @ApiDoc({
    tag: 'orders',
    summary:
      'One kitchen order as the kitchen screen shows it, in any status; 404 for any other order.',
    response: kitchenOrderViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'CONFLICT'],
  })
  async get(
    @CurrentPrincipal() principal: StaffPrincipal,
    @Param('orderId', new UuidParamPipe()) orderId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<KitchenOrderView> {
    const order = await this.kitchen.get(principal, orderId);
    res.setHeader('ETag', versionEtag(order.version));
    return order;
  }
}

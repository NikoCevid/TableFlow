import { Controller, Get, Inject, Query } from '@nestjs/common';
import {
  eventPageSchema,
  type ListEventsQuery,
  listEventsQuerySchema,
} from '@tableflow/validation';

import { ZodPipe } from '../../common/http/zod.pipe.ts';
import {
  AllowDevice,
  CurrentKitchenActor,
  type KitchenActor,
  RequirePermission,
} from '../../common/security/policies.ts';
import { ApiDoc } from '../../openapi/api-doc.decorator.ts';
import { type EventPage, EventsService } from './events.service.ts';

/** Realtime catch-up: what a staff client missed while it was disconnected. */
@Controller('venues/:venueId/events')
export class EventsController {
  constructor(@Inject(EventsService) private readonly events: EventsService) {}

  @Get()
  @RequirePermission('order.read')
  // A-205 phase 2e: the kitchen device catches up like any screen of its venue.
  @AllowDevice()
  @ApiDoc({
    tag: 'realtime',
    summary:
      'Events after a seq (catch-up after a reconnect). Without `after`: only the current lastSeq.',
    query: listEventsQuerySchema,
    response: eventPageSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED'],
  })
  list(
    @CurrentKitchenActor() actor: KitchenActor,
    @Query(new ZodPipe(listEventsQuerySchema)) query: ListEventsQuery,
  ): Promise<EventPage> {
    return this.events.list(
      actor.kind === 'staff'
        ? { venueId: actor.principal.venueId, userId: actor.principal.userId }
        : { venueId: actor.device.venueId },
      query,
    );
  }
}

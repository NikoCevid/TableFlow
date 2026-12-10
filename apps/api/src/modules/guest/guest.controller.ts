import { Body, Controller, Get, HttpCode, Headers, Inject, Param, Post, Res } from '@nestjs/common';
import type { Env } from '@tableflow/config';
import {
  type CreateGuestSessionInput,
  type GuestLocationInput,
  type GuestVenueDto,
  createGuestSessionSchema,
  guestLocationResultSchema,
  guestLocationSchema,
  guestMenuSchema,
  guestSessionViewSchema,
  guestVenueSchema,
} from '@tableflow/validation';
import type { Response } from 'express';
import { ifNoneMatchSatisfied } from '../../common/http/etag.ts';
import { sendImage } from '../../common/http/image-response.ts';
import type { GuestPrincipal, RequestMeta } from '../../common/http/request-context.ts';
import { setGuestCookie } from '../../common/http/session-cookie.ts';
import { UuidParamPipe } from '../../common/http/uuid-param.pipe.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import {
  CurrentGuest,
  GuestOnly,
  MaybeGuest,
  Meta,
  OptionalGuest,
  Public,
} from '../../common/security/policies.ts';
import { RateLimit } from '../../common/security/rate-limit.decorator.ts';
import { ENV } from '../../common/tokens.ts';
import { ApiDoc } from '../../openapi/api-doc.decorator.ts';
import { MediaService } from '../media/media.service.ts';
import { MenuService } from '../menu/menu.service.ts';
import { GuestSessionService, type GuestSessionView } from './guest-session.service.ts';

/**
 * Guest endpoints. No venue id, table id or session id is ever taken from the
 * request: everything is derived from the scanned token or the session cookie.
 * Every limit here FAILS CLOSED: an anonymous endpoint without a working rate
 * limiter is not served.
 */
@Controller('guest')
export class GuestController {
  constructor(
    @Inject(GuestSessionService) private readonly sessions: GuestSessionService,
    @Inject(MenuService) private readonly menus: MenuService,
    @Inject(MediaService) private readonly media: MediaService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @Post('sessions')
  @Public()
  @OptionalGuest()
  @RateLimit(
    // Narrowest first, and evaluation stops at the first refusal: one phone
    // hammering one code is stopped by its own budget and spends neither the
    // budget of its network (a whole café shares one address) nor the table's.
    { rule: 'guestSessionCreatePerCodeAndIp', by: 'qrTokenAndIp', onLimiterFailure: 'closed' },
    { rule: 'guestSessionCreatePerIp', by: 'ip', onLimiterFailure: 'closed' },
    { rule: 'guestSessionCreatePerCode', by: 'qrToken', onLimiterFailure: 'closed' },
  )
  @ApiDoc({
    tag: 'guest',
    summary: 'Start a guest session from a scanned QR token (sets the guest cookie)',
    body: createGuestSessionSchema,
    status: 201,
    response: guestSessionViewSchema,
    errors: ['QR_INVALID', 'ORDERING_PAUSED', 'CONFLICT', 'RATE_LIMITED'],
  })
  async start(
    @Body(new ZodPipe(createGuestSessionSchema)) body: CreateGuestSessionInput,
    @MaybeGuest() current: GuestPrincipal | undefined,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<GuestSessionView> {
    const started = await this.sessions.start(body.token, current, meta, {
      switchTable: body.switchTable === true,
    });
    // The view first: if it fails, no cookie for a session that cannot be used is sent.
    const view = await this.sessions.view(started.guest);
    if (started.token === undefined) {
      // The same code was scanned again: the existing session answers.
      res.status(200);
    } else {
      setGuestCookie(res, this.env, started.token, started.guest.expiresAt);
      res.status(201);
    }
    return view;
  }

  @Get('session')
  @GuestOnly()
  @RateLimit(
    { rule: 'guestReadPerSession', by: 'guest', onLimiterFailure: 'closed' },
    { rule: 'guestReadPerIp', by: 'ip', onLimiterFailure: 'closed' },
  )
  @ApiDoc({
    tag: 'guest',
    summary: 'The table and venue of the current guest session',
    response: guestSessionViewSchema,
    errors: ['UNAUTHENTICATED', 'SESSION_EXPIRED', 'RATE_LIMITED'],
  })
  current(@CurrentGuest() guest: GuestPrincipal): Promise<GuestSessionView> {
    return this.sessions.view(guest);
  }

  @Get('venue')
  @GuestOnly()
  @RateLimit(
    { rule: 'guestReadPerSession', by: 'guest', onLimiterFailure: 'closed' },
    { rule: 'guestReadPerIp', by: 'ip', onLimiterFailure: 'closed' },
  )
  @ApiDoc({
    tag: 'guest',
    summary:
      "Who runs the venue the guest is at, for the privacy page (A-218): the venue's own name, address and contact",
    response: guestVenueSchema,
    errors: ['UNAUTHENTICATED', 'SESSION_EXPIRED', 'RATE_LIMITED'],
  })
  venue(@CurrentGuest() guest: GuestPrincipal): Promise<GuestVenueDto> {
    return this.sessions.venue(guest);
  }

  @Post('session/location')
  @GuestOnly()
  @HttpCode(200)
  @RateLimit(
    { rule: 'guestLocationPerSession', by: 'guest', onLimiterFailure: 'closed' },
    { rule: 'guestLocationPerIp', by: 'ip', onLimiterFailure: 'closed' },
  )
  @ApiDoc({
    tag: 'guest',
    summary:
      'Check that the guest is in the venue (A-213 B15): the position the phone reports, or why there is none. Only the outcome is kept; the position is never stored, logged or returned.',
    body: guestLocationSchema,
    response: guestLocationResultSchema,
    errors: ['UNAUTHENTICATED', 'SESSION_EXPIRED', 'CONFLICT', 'VALIDATION_FAILED', 'RATE_LIMITED'],
  })
  location(
    @CurrentGuest() guest: GuestPrincipal,
    @Body(new ZodPipe(guestLocationSchema)) body: GuestLocationInput,
  ): Promise<{ readonly outcome: string }> {
    return this.sessions.checkLocation(guest, body);
  }

  @Get('menu')
  @GuestOnly()
  @RateLimit(
    { rule: 'guestReadPerSession', by: 'guest', onLimiterFailure: 'closed' },
    { rule: 'guestReadPerIp', by: 'ip', onLimiterFailure: 'closed' },
  )
  @ApiDoc({
    tag: 'guest',
    summary:
      'The menu of the venue the guest is at: what is on offer now, with prices in minor units. Supports If-None-Match.',
    response: guestMenuSchema,
    errors: ['UNAUTHENTICATED', 'SESSION_EXPIRED', 'RATE_LIMITED'],
  })
  async menu(
    @CurrentGuest() guest: GuestPrincipal,
    @Headers('if-none-match') ifNoneMatch: unknown,
    @Res() res: Response,
  ): Promise<void> {
    // Read BEFORE the menu: if the menu changes in between, the tag is older than
    // the answer and the next request just gets the menu again. Never the reverse.
    const etag = await this.menus.guestMenuTag(guest);
    res
      .setHeader('ETag', etag)
      // private: the answer depends on the guest cookie and must stay in this
      // browser. Vary: a phone that moves to another venue's table gets that
      // venue's menu, not a cached one. no-cache: always asked again (the ETag
      // makes that a 304), so "sold out" shows at once (A-184, changes A-89).
      .setHeader('Cache-Control', 'private, no-cache')
      .vary('Cookie');
    if (ifNoneMatchSatisfied(ifNoneMatch, etag)) {
      res.status(304).end();
      return;
    }
    const body = JSON.stringify(await this.menus.guestMenu(guest));
    res.status(200).type('application/json').send(body);
  }

  @Get('media/:mediaId')
  @GuestOnly()
  @RateLimit(
    { rule: 'guestMediaPerSession', by: 'guest', onLimiterFailure: 'closed' },
    { rule: 'guestMediaPerIp', by: 'ip', onLimiterFailure: 'closed' },
  )
  @ApiDoc({
    tag: 'guest',
    summary: "An image the menu of the guest's venue shows (always image/webp)",
    errors: ['UNAUTHENTICATED', 'SESSION_EXPIRED', 'NOT_FOUND', 'RATE_LIMITED'],
  })
  async image(
    @CurrentGuest() guest: GuestPrincipal,
    @Param('mediaId', new UuidParamPipe()) mediaId: string,
    @Res() res: Response,
  ): Promise<void> {
    sendImage(res, await this.media.guestContent(guest, mediaId));
  }
}

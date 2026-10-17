import { Body, Controller, Get, Headers, Inject, Param, Post, Res } from '@nestjs/common';
import type { Env } from '@tableflow/config';
import {
  type CreateGuestSessionInput,
  createGuestSessionSchema,
  guestMenuSchema,
  guestSessionViewSchema,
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
import { sha256Hex } from '../../common/security/tokens.ts';
import { ENV } from '../../common/tokens.ts';
import { ApiDoc } from '../../openapi/api-doc.decorator.ts';
import { MediaService } from '../media/media.service.ts';
import { MenuService } from '../menu/menu.service.ts';
import { GuestSessionService, type GuestSessionView } from './guest-session.service.ts';

/**
 * How long a guest's browser may show the menu without asking again. Short:
 * a price or a "sold out" is on every phone within this time. An order is
 * always priced and checked by the server, whatever the phone shows.
 */
export const GUEST_MENU_MAX_AGE_SECONDS = 30;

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
    const body = JSON.stringify(await this.menus.guestMenu(guest));
    // Strong validator: the same bytes, the same tag.
    const etag = `"${sha256Hex(body).slice(0, 32)}"`;
    res
      .setHeader('ETag', etag)
      // private: the answer depends on the guest cookie and must stay in this
      // browser. Vary: a phone that moves to another venue's table gets that
      // venue's menu, not a cached one.
      .setHeader('Cache-Control', `private, max-age=${String(GUEST_MENU_MAX_AGE_SECONDS)}`)
      .vary('Cookie');
    if (ifNoneMatchSatisfied(ifNoneMatch, etag)) {
      res.status(304).end();
      return;
    }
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

import { Body, Controller, HttpCode, Inject, Param, Post } from '@nestjs/common';
import { type CopyMenuInput, copyMenuSchema, menuCopiedSchema } from '@tableflow/validation';
import type { RequestMeta, SessionContext } from '../../common/http/request-context.ts';
import { UuidParamPipe } from '../../common/http/uuid-param.pipe.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import { CurrentSession, Meta, PlatformAdminOnly } from '../../common/security/policies.ts';
import { RateLimit } from '../../common/security/rate-limit.decorator.ts';
import { ApiDoc } from '../../openapi/api-doc.decorator.ts';
import { type MenuCopied, MenuCopyService } from './menu-copy.service.ts';

/**
 * "Kopiraj meni iz drugog kafića" (A-190). A platform route: the only one that
 * touches two venues, which no member of either may do.
 */
@Controller('platform/venues/:venueId/menu')
export class PlatformMenuController {
  constructor(@Inject(MenuCopyService) private readonly copier: MenuCopyService) {}

  @Post('copy')
  @HttpCode(201)
  @PlatformAdminOnly()
  @RateLimit({ rule: 'platformWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    tag: 'platform',
    summary:
      "Copy another venue's menu into this venue's empty one (new rows, images as new files; without prices: 0 and hidden)",
    body: copyMenuSchema,
    status: 201,
    response: menuCopiedSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'RATE_LIMITED'],
  })
  copy(
    @CurrentSession() session: SessionContext,
    @Param('venueId', new UuidParamPipe()) venueId: string,
    @Body(new ZodPipe(copyMenuSchema)) body: CopyMenuInput,
    @Meta() meta: RequestMeta,
  ): Promise<MenuCopied> {
    return this.copier.copy({ platform: true, userId: session.userId, venueId }, body, meta);
  }
}

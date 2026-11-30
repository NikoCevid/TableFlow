import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Post, Res } from '@nestjs/common';
import {
  type CatalogImportInput,
  type CopyMenuInput,
  catalogImportSchema,
  catalogImportedSchema,
  copyMenuSchema,
  menuCopiedSchema,
  venueCatalogViewSchema,
} from '@tableflow/validation';
import type { Response } from 'express';
import {
  IDEMPOTENT_REPLAY_HEADER,
  requireIdempotencyKey,
} from '../../common/http/idempotency-key.ts';
import type { RequestMeta, SessionContext } from '../../common/http/request-context.ts';
import { UuidParamPipe } from '../../common/http/uuid-param.pipe.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import { CurrentSession, Meta, PlatformAdminOnly } from '../../common/security/policies.ts';
import { RateLimit } from '../../common/security/rate-limit.decorator.ts';
import { ApiDoc } from '../../openapi/api-doc.decorator.ts';
import { CatalogImportService, type VenueCatalogView } from '../catalog/catalog-import.service.ts';
import { type MenuCopied, MenuCopyService } from './menu-copy.service.ts';

/**
 * "Kopiraj meni iz drugog lokala" (A-190). A platform route: the only one that
 * touches two venues, which no member of either may do.
 */
@Controller('platform/venues/:venueId/menu')
export class PlatformMenuController {
  constructor(
    @Inject(MenuCopyService) private readonly copier: MenuCopyService,
    @Inject(CatalogImportService) private readonly catalog: CatalogImportService,
  ) {}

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

  @Get('catalog')
  @PlatformAdminOnly()
  @ApiDoc({
    tag: 'platform',
    summary:
      'The catalogue as "Dodaj iz kataloga" of this venue needs it: each item with how many products the venue already has from it and the category it would go into (A-194)',
    response: venueCatalogViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN'],
  })
  catalogForVenue(
    @CurrentSession() session: SessionContext,
    @Param('venueId', new UuidParamPipe()) venueId: string,
  ): Promise<VenueCatalogView> {
    return this.catalog.preview({ platform: true, userId: session.userId, venueId });
  }

  @Post('catalog-import')
  @HttpCode(201)
  @PlatformAdminOnly()
  @RateLimit({ rule: 'catalogWritePerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    idempotencyKey: true,
    tag: 'platform',
    summary:
      "Add catalogue items to this venue's menu (requires Idempotency-Key): new products, price 0 and hidden; already added ones skipped unless allowDuplicate (A-194)",
    body: catalogImportSchema,
    status: 201,
    response: catalogImportedSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED', 'CONFLICT', 'RATE_LIMITED'],
  })
  async importFromCatalog(
    @CurrentSession() session: SessionContext,
    @Param('venueId', new UuidParamPipe()) venueId: string,
    @Headers('idempotency-key') idempotencyKey: unknown,
    @Body(new ZodPipe(catalogImportSchema)) body: CatalogImportInput,
    @Meta() meta: RequestMeta,
    @Res() res: Response,
  ): Promise<void> {
    const key = requireIdempotencyKey(idempotencyKey);
    const outcome = await this.catalog.import(
      { platform: true, userId: session.userId, venueId },
      body,
      key,
      meta,
    );
    if (outcome.replayed) res.setHeader(IDEMPOTENT_REPLAY_HEADER, 'true');
    res.status(outcome.status).json(outcome.body);
  }
}

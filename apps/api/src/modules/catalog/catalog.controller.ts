import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Req,
  Res,
} from '@nestjs/common';
import { IMAGE_UPLOAD } from '@tableflow/shared';
import {
  announcedCatalogImageSchema,
  type CreateCatalogCategoryInput,
  type CreateCatalogImageInput,
  type CreateCatalogItemInput,
  catalogCategoryViewSchema,
  catalogImageViewSchema,
  catalogItemViewSchema,
  catalogViewSchema,
  createCatalogCategorySchema,
  createCatalogImageSchema,
  createCatalogItemSchema,
  type UpdateCatalogCategoryInput,
  type UpdateCatalogItemInput,
  updateCatalogCategorySchema,
  updateCatalogItemSchema,
} from '@tableflow/validation';
import type { Request, Response } from 'express';
import { requireIfMatchVersion, versionEtag } from '../../common/http/etag.ts';
import { sendImage } from '../../common/http/image-response.ts';
import { declaredBodyLength, readRawBody } from '../../common/http/raw-body.ts';
import type { RequestMeta, SessionContext } from '../../common/http/request-context.ts';
import { UuidParamPipe } from '../../common/http/uuid-param.pipe.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import { CurrentSession, Meta, PlatformAdminOnly } from '../../common/security/policies.ts';
import { RateLimit } from '../../common/security/rate-limit.decorator.ts';
import { ApiDoc } from '../../openapi/api-doc.decorator.ts';
import {
  type CatalogImageView,
  CatalogImagesService,
  type CatalogUploadInstructions,
} from './catalog-images.service.ts';
import {
  type CatalogCategoryView,
  type CatalogItemView,
  CatalogService,
  type CatalogView,
} from './catalog.service.ts';

const WRITE_LIMIT = { rule: 'catalogWritePerUser', by: 'user', onLimiterFailure: 'open' } as const;
const CREATE_ERRORS = ['FORBIDDEN', 'VALIDATION_FAILED', 'CONFLICT', 'RATE_LIMITED'] as const;
const CHANGE_ERRORS = [...CREATE_ERRORS, 'NOT_FOUND', 'VERSION_CONFLICT'] as const;

function withEtag<T extends { readonly version: number }>(res: Response, view: T): T {
  res.setHeader('ETag', versionEtag(view.version));
  return view;
}

/**
 * The platform's product catalogue (A-194): platform administrators only (with
 * their second factor, as every platform route), and RLS lets nobody else
 * read or write it either. Owners and managers do not see it.
 */
@Controller('platform/catalog')
export class PlatformCatalogController {
  constructor(
    @Inject(CatalogService) private readonly catalog: CatalogService,
    @Inject(CatalogImagesService) private readonly images: CatalogImagesService,
  ) {}

  @Get()
  @PlatformAdminOnly()
  @ApiDoc({
    tag: 'platform',
    summary: 'The whole catalogue: live categories and items (at most 2000 items)',
    response: catalogViewSchema,
    errors: ['FORBIDDEN'],
  })
  view(@CurrentSession() session: SessionContext): Promise<CatalogView> {
    return this.catalog.view(session);
  }

  // ---- categories ----------------------------------------------------------------

  @Post('categories')
  @HttpCode(201)
  @PlatformAdminOnly()
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    tag: 'platform',
    summary:
      'Create a catalogue category (the id is chosen by the client: the same id and body again is the same category)',
    body: createCatalogCategorySchema,
    status: 201,
    response: catalogCategoryViewSchema,
    errors: CREATE_ERRORS,
  })
  async createCategory(
    @CurrentSession() session: SessionContext,
    @Body(new ZodPipe(createCatalogCategorySchema)) body: CreateCatalogCategoryInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CatalogCategoryView> {
    return withEtag(res, await this.catalog.createCategory(session, body, meta));
  }

  @Patch('categories/:categoryId')
  @PlatformAdminOnly()
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    ifMatch: true,
    tag: 'platform',
    summary: 'Rename or reorder a catalogue category. Requires If-Match.',
    body: updateCatalogCategorySchema,
    response: catalogCategoryViewSchema,
    errors: CHANGE_ERRORS,
  })
  async updateCategory(
    @CurrentSession() session: SessionContext,
    @Param('categoryId', new UuidParamPipe()) categoryId: string,
    @Headers('if-match') ifMatch: unknown,
    @Body(new ZodPipe(updateCatalogCategorySchema)) body: UpdateCatalogCategoryInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CatalogCategoryView> {
    return withEtag(
      res,
      await this.catalog.updateCategory(
        session,
        categoryId,
        body,
        requireIfMatchVersion(ifMatch),
        meta,
      ),
    );
  }

  @Delete('categories/:categoryId')
  @HttpCode(204)
  @PlatformAdminOnly()
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    ifMatch: true,
    tag: 'platform',
    summary: 'Remove a catalogue category (soft). Refused while it has items. Requires If-Match.',
    status: 204,
    errors: CHANGE_ERRORS,
  })
  async removeCategory(
    @CurrentSession() session: SessionContext,
    @Param('categoryId', new UuidParamPipe()) categoryId: string,
    @Headers('if-match') ifMatch: unknown,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.catalog.removeCategory(session, categoryId, requireIfMatchVersion(ifMatch), meta);
  }

  // ---- items ---------------------------------------------------------------------

  @Post('items')
  @HttpCode(201)
  @PlatformAdminOnly()
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    tag: 'platform',
    summary:
      'Create a catalogue item (the id is chosen by the client: the same id and body again is the same item)',
    body: createCatalogItemSchema,
    status: 201,
    response: catalogItemViewSchema,
    errors: CREATE_ERRORS,
  })
  async createItem(
    @CurrentSession() session: SessionContext,
    @Body(new ZodPipe(createCatalogItemSchema)) body: CreateCatalogItemInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CatalogItemView> {
    return withEtag(res, await this.catalog.createItem(session, body, meta));
  }

  @Patch('items/:itemId')
  @PlatformAdminOnly()
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    ifMatch: true,
    tag: 'platform',
    summary:
      'Change a catalogue item (venues that added it keep their own product). Requires If-Match.',
    body: updateCatalogItemSchema,
    response: catalogItemViewSchema,
    errors: CHANGE_ERRORS,
  })
  async updateItem(
    @CurrentSession() session: SessionContext,
    @Param('itemId', new UuidParamPipe()) itemId: string,
    @Headers('if-match') ifMatch: unknown,
    @Body(new ZodPipe(updateCatalogItemSchema)) body: UpdateCatalogItemInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CatalogItemView> {
    return withEtag(
      res,
      await this.catalog.updateItem(session, itemId, body, requireIfMatchVersion(ifMatch), meta),
    );
  }

  @Delete('items/:itemId')
  @HttpCode(204)
  @PlatformAdminOnly()
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    ifMatch: true,
    tag: 'platform',
    summary:
      'Remove a catalogue item (soft): it can no longer be added; products made from it stay. Requires If-Match.',
    status: 204,
    errors: CHANGE_ERRORS,
  })
  async removeItem(
    @CurrentSession() session: SessionContext,
    @Param('itemId', new UuidParamPipe()) itemId: string,
    @Headers('if-match') ifMatch: unknown,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.catalog.removeItem(session, itemId, requireIfMatchVersion(ifMatch), meta);
  }

  // ---- pictures ------------------------------------------------------------------

  @Post('images')
  @HttpCode(201)
  @PlatformAdminOnly()
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    tag: 'platform',
    summary:
      'Announce a catalogue picture (JPEG, PNG or WebP) with the right to use it; then send the bytes and complete',
    body: createCatalogImageSchema,
    status: 201,
    response: announcedCatalogImageSchema,
    errors: CREATE_ERRORS,
  })
  announceImage(
    @CurrentSession() session: SessionContext,
    @Body(new ZodPipe(createCatalogImageSchema)) body: CreateCatalogImageInput,
    @Meta() meta: RequestMeta,
  ): Promise<{ image: CatalogImageView; upload: CatalogUploadInstructions }> {
    return this.images.announce(session, body, meta);
  }

  @Get('images/:imageId/content')
  @PlatformAdminOnly()
  @ApiDoc({
    tag: 'platform',
    summary: 'A catalogue picture itself (always image/webp), once it is READY',
    errors: ['NOT_FOUND', 'FORBIDDEN'],
  })
  async imageContent(
    @CurrentSession() session: SessionContext,
    @Param('imageId', new UuidParamPipe()) imageId: string,
    @Res() res: Response,
  ): Promise<void> {
    sendImage(res, await this.images.content(session, imageId));
  }

  @Put('images/:imageId/content')
  @HttpCode(204)
  @PlatformAdminOnly()
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    tag: 'platform',
    summary:
      'Send the bytes of an announced catalogue picture through the API (raw body; only when via=api)',
    status: 204,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED', 'CONFLICT', 'RATE_LIMITED'],
  })
  async receiveImage(
    @CurrentSession() session: SessionContext,
    @Param('imageId', new UuidParamPipe()) imageId: string,
    @Req() req: Request,
  ): Promise<void> {
    this.images.assertUploadsThroughApi();
    const declared = declaredBodyLength(req, IMAGE_UPLOAD.maxBytes);
    await this.images.receive(session, imageId, req.headers['content-type'], declared, () =>
      readRawBody(req, IMAGE_UPLOAD.maxBytes),
    );
  }

  @Post('images/:imageId/complete')
  @HttpCode(200)
  @PlatformAdminOnly()
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    tag: 'platform',
    summary:
      'Inspect and re-encode an uploaded catalogue picture. Answers the READY picture; anything else is refused.',
    response: catalogImageViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED', 'CONFLICT', 'RATE_LIMITED'],
  })
  completeImage(
    @CurrentSession() session: SessionContext,
    @Param('imageId', new UuidParamPipe()) imageId: string,
    @Meta() meta: RequestMeta,
  ): Promise<CatalogImageView> {
    return this.images.complete(session, imageId, meta);
  }
}

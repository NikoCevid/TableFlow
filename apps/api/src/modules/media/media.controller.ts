import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { IMAGE_UPLOAD } from '@tableflow/shared';
import {
  announcedUploadSchema,
  type CreateMediaUploadInput,
  createMediaUploadSchema,
  type CursorPagination,
  cursorPaginationSchema,
  mediaPageSchema,
  mediaViewSchema,
} from '@tableflow/validation';
import type { Request, Response } from 'express';
import { sendImage } from '../../common/http/image-response.ts';
import { declaredBodyLength, readRawBody } from '../../common/http/raw-body.ts';
import type { RequestMeta, StaffPrincipal } from '../../common/http/request-context.ts';
import { UuidParamPipe } from '../../common/http/uuid-param.pipe.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import { CurrentPrincipal, Meta, RequirePermission } from '../../common/security/policies.ts';
import { RateLimit } from '../../common/security/rate-limit.decorator.ts';
import { ApiDoc } from '../../openapi/api-doc.decorator.ts';
import {
  type MediaPage,
  MediaService,
  type MediaView,
  type UploadInstructions,
} from './media.service.ts';

const WRITE_LIMIT = { rule: 'mediaWritePerUser', by: 'user', onLimiterFailure: 'open' } as const;

/**
 * Images of a venue. Uploading one takes three calls:
 *
 *   POST   /media                 announce it, get upload instructions
 *   PUT    <upload.url>           send the bytes (to object storage, or to this API)
 *   POST   /media/:id/complete    have it inspected and re-encoded
 *
 * Only then can the image be shown or attached to a product.
 */
@Controller('venues/:venueId/media')
export class MediaController {
  constructor(@Inject(MediaService) private readonly media: MediaService) {}

  @Get()
  @RequirePermission('menu.read')
  @ApiDoc({
    tag: 'media',
    summary: 'Images of the venue that are ready to use, newest first',
    query: cursorPaginationSchema,
    response: mediaPageSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED'],
  })
  list(
    @CurrentPrincipal() principal: StaffPrincipal,
    @Query(new ZodPipe(cursorPaginationSchema)) page: CursorPagination,
  ): Promise<MediaPage> {
    return this.media.list(principal, page);
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('menu.write')
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    tag: 'media',
    summary:
      'Announce an image upload (JPEG, PNG or WebP). Returns where to send the bytes; then call complete.',
    body: createMediaUploadSchema,
    status: 201,
    response: announcedUploadSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED', 'CONFLICT', 'RATE_LIMITED'],
  })
  announce(
    @CurrentPrincipal() principal: StaffPrincipal,
    @Body(new ZodPipe(createMediaUploadSchema)) body: CreateMediaUploadInput,
    @Meta() meta: RequestMeta,
  ): Promise<{ media: MediaView; upload: UploadInstructions }> {
    return this.media.announce(principal, body, meta);
  }

  @Get(':mediaId')
  @RequirePermission('menu.read')
  @ApiDoc({
    tag: 'media',
    summary: 'One image',
    response: mediaViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN'],
  })
  get(
    @CurrentPrincipal() principal: StaffPrincipal,
    @Param('mediaId', new UuidParamPipe()) mediaId: string,
  ): Promise<MediaView> {
    return this.media.get(principal, mediaId);
  }

  @Get(':mediaId/content')
  @RequirePermission('menu.read')
  @ApiDoc({
    tag: 'media',
    summary: 'The image itself (always image/webp), once it is READY',
    errors: ['NOT_FOUND', 'FORBIDDEN'],
  })
  async content(
    @CurrentPrincipal() principal: StaffPrincipal,
    @Param('mediaId', new UuidParamPipe()) mediaId: string,
    @Res() res: Response,
  ): Promise<void> {
    sendImage(res, await this.media.content(principal, mediaId));
  }

  @Put(':mediaId/content')
  @HttpCode(204)
  @RequirePermission('menu.write')
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    tag: 'media',
    summary:
      'Send the bytes of an announced upload through the API (raw body; only when the upload instructions say via=api)',
    status: 204,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED', 'CONFLICT', 'RATE_LIMITED'],
  })
  async receive(
    @CurrentPrincipal() principal: StaffPrincipal,
    @Param('mediaId', new UuidParamPipe()) mediaId: string,
    @Req() req: Request,
  ): Promise<void> {
    this.media.assertUploadsThroughApi();
    // Only the headers so far. The body is read by the service once it knows
    // the upload is expected, and here rather than in a middleware: every
    // guard has already passed.
    const declared = declaredBodyLength(req, IMAGE_UPLOAD.maxBytes);
    await this.media.receive(principal, mediaId, req.headers['content-type'], declared, () =>
      readRawBody(req, IMAGE_UPLOAD.maxBytes),
    );
  }

  @Post(':mediaId/complete')
  @HttpCode(200)
  @RequirePermission('menu.write')
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    tag: 'media',
    summary:
      'Inspect and re-encode the uploaded file. Answers the READY image; a file that is not an acceptable image is refused and the upload is closed.',
    response: mediaViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED', 'CONFLICT', 'RATE_LIMITED'],
  })
  complete(
    @CurrentPrincipal() principal: StaffPrincipal,
    @Param('mediaId', new UuidParamPipe()) mediaId: string,
    @Meta() meta: RequestMeta,
  ): Promise<MediaView> {
    return this.media.complete(principal, mediaId, meta);
  }

  @Delete(':mediaId')
  @HttpCode(204)
  @RequirePermission('menu.write')
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    tag: 'media',
    summary: 'Delete an image. Refused while a product shows it.',
    status: 204,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'RATE_LIMITED'],
  })
  async remove(
    @CurrentPrincipal() principal: StaffPrincipal,
    @Param('mediaId', new UuidParamPipe()) mediaId: string,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.media.remove(principal, mediaId, meta);
  }
}

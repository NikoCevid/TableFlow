import { z } from 'zod';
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
  Query,
  Res,
} from '@nestjs/common';
import {
  categoryViewSchema,
  type CreateCategoryInput,
  createCategorySchema,
  type CreateModifierGroupInput,
  createModifierGroupSchema,
  type CreateModifierInput,
  createModifierSchema,
  type CreateProductInput,
  createProductSchema,
  type ListProductsQuery,
  listProductsQuerySchema,
  modifierGroupViewSchema,
  modifierViewSchema,
  type ProductAvailabilityInput,
  productAvailabilitySchema,
  productAvailabilityViewSchema,
  type ProductBasePriceInput,
  productBasePriceSchema,
  type ProductPriceInput,
  productPriceSchema,
  productViewSchema,
  staffMenuSchema,
  type UpdateCategoryInput,
  updateCategorySchema,
  type UpdateModifierGroupInput,
  updateModifierGroupSchema,
  type UpdateModifierInput,
  updateModifierSchema,
  type UpdateProductInput,
  updateProductSchema,
} from '@tableflow/validation';
import type { Response } from 'express';
import { requireIfMatchVersion, versionEtag } from '../../common/http/etag.ts';
import type { RequestMeta } from '../../common/http/request-context.ts';
import type { VenueActor } from '../../common/security/staff-access.ts';
import { UuidParamPipe } from '../../common/http/uuid-param.pipe.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import { CurrentActor, Meta, RequirePermission } from '../../common/security/policies.ts';
import { RateLimit } from '../../common/security/rate-limit.decorator.ts';
import { ApiDoc } from '../../openapi/api-doc.decorator.ts';
import { CategoriesService } from './categories.service.ts';
import type { CategoryView, ModifierGroupView, ModifierView, ProductView } from './menu-common.ts';
import { MenuService, type StaffMenuView } from './menu.service.ts';
import { ModifiersService } from './modifiers.service.ts';
import { ProductsService } from './products.service.ts';

/**
 * Menu administration. Reading needs `menu.read` (every role), changing needs
 * `menu.write` (owner, manager); sold out or back on offer needs only
 * `menu.availability` (every role, A-184).
 *
 * Every change of an existing item must send `If-Match` with the ETag the
 * editor got from GET (or from the previous change): two people editing the
 * same item cannot silently overwrite each other.
 */
const READ_ERRORS = ['NOT_FOUND', 'FORBIDDEN'] as const;
const CREATE_ERRORS = [
  'NOT_FOUND',
  'FORBIDDEN',
  'VALIDATION_FAILED',
  'CONFLICT',
  'RATE_LIMITED',
] as const;
const CHANGE_ERRORS = [...CREATE_ERRORS, 'VERSION_CONFLICT'] as const;

/** Fails open like every staff limit: the session, the permission and the audit trail still apply. */
const WRITE_LIMIT = { rule: 'menuWritePerUser', by: 'user', onLimiterFailure: 'open' } as const;

function withEtag<T extends { readonly version: number }>(res: Response, view: T): T {
  res.setHeader('ETag', versionEtag(view.version));
  return view;
}

@Controller('venues/:venueId/menu')
export class StaffMenuController {
  constructor(@Inject(MenuService) private readonly menu: MenuService) {}

  @Get()
  @RequirePermission('menu.read')
  @ApiDoc({
    tag: 'menu',
    summary:
      'The whole menu of the venue in one answer: categories, products, modifier groups (also what guests do not see)',
    response: staffMenuSchema,
    errors: READ_ERRORS,
  })
  get(@CurrentActor() principal: VenueActor): Promise<StaffMenuView> {
    return this.menu.staffMenu(principal);
  }
}

@Controller('venues/:venueId/categories')
export class CategoriesController {
  constructor(@Inject(CategoriesService) private readonly categories: CategoriesService) {}

  @Get()
  @RequirePermission('menu.read')
  @ApiDoc({
    tag: 'menu',
    summary: 'Categories in display order',
    response: z.array(categoryViewSchema),
    errors: READ_ERRORS,
  })
  list(@CurrentActor() principal: VenueActor): Promise<CategoryView[]> {
    return this.categories.list(principal);
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('menu.write')
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    tag: 'menu',
    summary: 'Create a category',
    body: createCategorySchema,
    status: 201,
    response: categoryViewSchema,
    errors: CREATE_ERRORS,
  })
  async create(
    @CurrentActor() principal: VenueActor,
    @Body(new ZodPipe(createCategorySchema)) body: CreateCategoryInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CategoryView> {
    return withEtag(res, await this.categories.create(principal, body, meta));
  }

  @Get(':categoryId')
  @RequirePermission('menu.read')
  @ApiDoc({
    tag: 'menu',
    summary: 'One category',
    response: categoryViewSchema,
    errors: READ_ERRORS,
  })
  async get(
    @CurrentActor() principal: VenueActor,
    @Param('categoryId', new UuidParamPipe()) categoryId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CategoryView> {
    return withEtag(res, await this.categories.get(principal, categoryId));
  }

  @Patch(':categoryId')
  @RequirePermission('menu.write')
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    ifMatch: true,
    tag: 'menu',
    summary: 'Update a category (rename, reorder, show or hide). Requires If-Match.',
    body: updateCategorySchema,
    response: categoryViewSchema,
    errors: CHANGE_ERRORS,
  })
  async update(
    @CurrentActor() principal: VenueActor,
    @Param('categoryId', new UuidParamPipe()) categoryId: string,
    @Headers('if-match') ifMatch: unknown,
    @Body(new ZodPipe(updateCategorySchema)) body: UpdateCategoryInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CategoryView> {
    return withEtag(
      res,
      await this.categories.update(
        principal,
        categoryId,
        body,
        requireIfMatchVersion(ifMatch),
        meta,
      ),
    );
  }

  @Delete(':categoryId')
  @HttpCode(204)
  @RequirePermission('menu.write')
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    ifMatch: true,
    tag: 'menu',
    summary: 'Delete a category. Refused while it has products. Requires If-Match.',
    status: 204,
    errors: CHANGE_ERRORS,
  })
  async remove(
    @CurrentActor() principal: VenueActor,
    @Param('categoryId', new UuidParamPipe()) categoryId: string,
    @Headers('if-match') ifMatch: unknown,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.categories.remove(principal, categoryId, requireIfMatchVersion(ifMatch), meta);
  }
}

@Controller('venues/:venueId/products')
export class ProductsController {
  constructor(@Inject(ProductsService) private readonly products: ProductsService) {}

  @Get()
  @RequirePermission('menu.read')
  @ApiDoc({
    tag: 'menu',
    summary: 'Products in display order, optionally of one category',
    query: listProductsQuerySchema,
    response: z.array(productViewSchema),
    errors: [...READ_ERRORS, 'VALIDATION_FAILED'],
  })
  list(
    @CurrentActor() principal: VenueActor,
    @Query(new ZodPipe(listProductsQuerySchema)) query: ListProductsQuery,
  ): Promise<ProductView[]> {
    return this.products.list(principal, query);
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('menu.write')
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    tag: 'menu',
    summary: 'Create a product. The price is the gross price in minor units (cents).',
    body: createProductSchema,
    status: 201,
    response: productViewSchema,
    errors: CREATE_ERRORS,
  })
  async create(
    @CurrentActor() principal: VenueActor,
    @Body(new ZodPipe(createProductSchema)) body: CreateProductInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ProductView> {
    return withEtag(res, await this.products.create(principal, body, meta));
  }

  @Get(':productId')
  @RequirePermission('menu.read')
  @ApiDoc({ tag: 'menu', summary: 'One product', response: productViewSchema, errors: READ_ERRORS })
  async get(
    @CurrentActor() principal: VenueActor,
    @Param('productId', new UuidParamPipe()) productId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ProductView> {
    return withEtag(res, await this.products.get(principal, productId));
  }

  @Patch(':productId')
  @RequirePermission('menu.write')
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    ifMatch: true,
    tag: 'menu',
    summary:
      'Update a product: price, texts, image, category, availability, modifier groups. Requires If-Match.',
    body: updateProductSchema,
    response: productViewSchema,
    errors: CHANGE_ERRORS,
  })
  async update(
    @CurrentActor() principal: VenueActor,
    @Param('productId', new UuidParamPipe()) productId: string,
    @Headers('if-match') ifMatch: unknown,
    @Body(new ZodPipe(updateProductSchema)) body: UpdateProductInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ProductView> {
    return withEtag(
      res,
      await this.products.update(principal, productId, body, requireIfMatchVersion(ifMatch), meta),
    );
  }

  @Patch(':productId/availability')
  @RequirePermission('menu.availability')
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    tag: 'menu',
    summary:
      'Mark a product sold out or back on offer, and nothing else. The same state again changes nothing.',
    body: productAvailabilitySchema,
    response: productAvailabilityViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED', 'RATE_LIMITED'],
  })
  setAvailability(
    @CurrentActor() principal: VenueActor,
    @Param('productId', new UuidParamPipe()) productId: string,
    @Body(new ZodPipe(productAvailabilitySchema)) body: ProductAvailabilityInput,
    @Meta() meta: RequestMeta,
  ) {
    return this.products.setAvailability(principal, productId, body.available, meta);
  }

  @Put(':productId/price')
  @RequirePermission('menu.price')
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    ifMatch: true,
    tag: 'menu',
    summary:
      "Change a product's price and nothing else: the owner (A-213). Requires If-Match with the product's ETag; audited. The same price again changes nothing.",
    body: productPriceSchema,
    response: productViewSchema,
    errors: CHANGE_ERRORS,
  })
  async setPrice(
    @CurrentActor() principal: VenueActor,
    @Param('productId', new UuidParamPipe()) productId: string,
    @Headers('if-match') ifMatch: unknown,
    @Body(new ZodPipe(productPriceSchema)) body: ProductPriceInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ProductView> {
    return withEtag(
      res,
      await this.products.setPrice(
        principal,
        productId,
        body.priceGross,
        requireIfMatchVersion(ifMatch),
        meta,
      ),
    );
  }

  @Put(':productId/base-price')
  @RequirePermission('menu.base_price')
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    ifMatch: true,
    tag: 'menu',
    summary:
      "Set or remove a product's base price and its date, nothing else: the owner and the platform (A-225). Without a date: the one it has, or the venue's reference date. Never a future date. Requires If-Match with the product's ETag; audited. The same again changes nothing.",
    body: productBasePriceSchema,
    response: productViewSchema,
    errors: CHANGE_ERRORS,
  })
  async setBasePrice(
    @CurrentActor() principal: VenueActor,
    @Param('productId', new UuidParamPipe()) productId: string,
    @Headers('if-match') ifMatch: unknown,
    @Body(new ZodPipe(productBasePriceSchema)) body: ProductBasePriceInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ProductView> {
    return withEtag(
      res,
      await this.products.setBasePrice(
        principal,
        productId,
        body,
        requireIfMatchVersion(ifMatch),
        meta,
      ),
    );
  }

  @Delete(':productId')
  @HttpCode(204)
  @RequirePermission('menu.write')
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    ifMatch: true,
    tag: 'menu',
    summary: 'Delete a product (soft: past orders keep it). Requires If-Match.',
    status: 204,
    errors: CHANGE_ERRORS,
  })
  async remove(
    @CurrentActor() principal: VenueActor,
    @Param('productId', new UuidParamPipe()) productId: string,
    @Headers('if-match') ifMatch: unknown,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.products.remove(principal, productId, requireIfMatchVersion(ifMatch), meta);
  }
}

@Controller('venues/:venueId/modifier-groups')
export class ModifierGroupsController {
  constructor(@Inject(ModifiersService) private readonly modifiers: ModifiersService) {}

  @Get()
  @RequirePermission('menu.read')
  @ApiDoc({
    tag: 'menu',
    summary: 'Modifier groups with their modifiers, in display order',
    response: z.array(modifierGroupViewSchema),
    errors: READ_ERRORS,
  })
  list(@CurrentActor() principal: VenueActor): Promise<ModifierGroupView[]> {
    return this.modifiers.listGroups(principal);
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('menu.write')
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    tag: 'menu',
    summary: 'Create a modifier group (how many of its modifiers a guest must and may choose)',
    body: createModifierGroupSchema,
    status: 201,
    response: modifierGroupViewSchema,
    errors: CREATE_ERRORS,
  })
  async create(
    @CurrentActor() principal: VenueActor,
    @Body(new ZodPipe(createModifierGroupSchema)) body: CreateModifierGroupInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ModifierGroupView> {
    return withEtag(res, await this.modifiers.createGroup(principal, body, meta));
  }

  @Get(':groupId')
  @RequirePermission('menu.read')
  @ApiDoc({
    tag: 'menu',
    summary: 'One modifier group with its modifiers',
    response: modifierGroupViewSchema,
    errors: READ_ERRORS,
  })
  async get(
    @CurrentActor() principal: VenueActor,
    @Param('groupId', new UuidParamPipe()) groupId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ModifierGroupView> {
    return withEtag(res, await this.modifiers.getGroup(principal, groupId));
  }

  @Patch(':groupId')
  @RequirePermission('menu.write')
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    ifMatch: true,
    tag: 'menu',
    summary: 'Update a modifier group. Requires If-Match.',
    body: updateModifierGroupSchema,
    response: modifierGroupViewSchema,
    errors: CHANGE_ERRORS,
  })
  async update(
    @CurrentActor() principal: VenueActor,
    @Param('groupId', new UuidParamPipe()) groupId: string,
    @Headers('if-match') ifMatch: unknown,
    @Body(new ZodPipe(updateModifierGroupSchema)) body: UpdateModifierGroupInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ModifierGroupView> {
    return withEtag(
      res,
      await this.modifiers.updateGroup(
        principal,
        groupId,
        body,
        requireIfMatchVersion(ifMatch),
        meta,
      ),
    );
  }

  @Delete(':groupId')
  @HttpCode(204)
  @RequirePermission('menu.write')
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    ifMatch: true,
    tag: 'menu',
    summary:
      'Delete a modifier group and its modifiers. Refused while a product offers it. Requires If-Match.',
    status: 204,
    errors: CHANGE_ERRORS,
  })
  async remove(
    @CurrentActor() principal: VenueActor,
    @Param('groupId', new UuidParamPipe()) groupId: string,
    @Headers('if-match') ifMatch: unknown,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.modifiers.removeGroup(principal, groupId, requireIfMatchVersion(ifMatch), meta);
  }

  // ---- modifiers of a group ------------------------------------------------

  @Post(':groupId/modifiers')
  @HttpCode(201)
  @RequirePermission('menu.write')
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    tag: 'menu',
    summary: 'Add a modifier to a group. The price is added to the unit price, in minor units.',
    body: createModifierSchema,
    status: 201,
    response: modifierViewSchema,
    errors: CREATE_ERRORS,
  })
  async createModifier(
    @CurrentActor() principal: VenueActor,
    @Param('groupId', new UuidParamPipe()) groupId: string,
    @Body(new ZodPipe(createModifierSchema)) body: CreateModifierInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ModifierView> {
    return withEtag(res, await this.modifiers.createModifier(principal, groupId, body, meta));
  }

  @Get(':groupId/modifiers/:modifierId')
  @RequirePermission('menu.read')
  @ApiDoc({
    tag: 'menu',
    summary: 'One modifier',
    response: modifierViewSchema,
    errors: READ_ERRORS,
  })
  async getModifier(
    @CurrentActor() principal: VenueActor,
    @Param('groupId', new UuidParamPipe()) groupId: string,
    @Param('modifierId', new UuidParamPipe()) modifierId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ModifierView> {
    return withEtag(res, await this.modifiers.getModifier(principal, groupId, modifierId));
  }

  @Patch(':groupId/modifiers/:modifierId')
  @RequirePermission('menu.write')
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    ifMatch: true,
    tag: 'menu',
    summary: 'Update a modifier. Requires If-Match with the ETag of the modifier.',
    body: updateModifierSchema,
    response: modifierViewSchema,
    errors: CHANGE_ERRORS,
  })
  async updateModifier(
    @CurrentActor() principal: VenueActor,
    @Param('groupId', new UuidParamPipe()) groupId: string,
    @Param('modifierId', new UuidParamPipe()) modifierId: string,
    @Headers('if-match') ifMatch: unknown,
    @Body(new ZodPipe(updateModifierSchema)) body: UpdateModifierInput,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ModifierView> {
    return withEtag(
      res,
      await this.modifiers.updateModifier(
        principal,
        groupId,
        modifierId,
        body,
        requireIfMatchVersion(ifMatch),
        meta,
      ),
    );
  }

  @Delete(':groupId/modifiers/:modifierId')
  @HttpCode(204)
  @RequirePermission('menu.write')
  @RateLimit(WRITE_LIMIT)
  @ApiDoc({
    ifMatch: true,
    tag: 'menu',
    summary: 'Delete a modifier. Requires If-Match with the ETag of the modifier.',
    status: 204,
    errors: CHANGE_ERRORS,
  })
  async removeModifier(
    @CurrentActor() principal: VenueActor,
    @Param('groupId', new UuidParamPipe()) groupId: string,
    @Param('modifierId', new UuidParamPipe()) modifierId: string,
    @Headers('if-match') ifMatch: unknown,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.modifiers.removeModifier(
      principal,
      groupId,
      modifierId,
      requireIfMatchVersion(ifMatch),
      meta,
    );
  }
}

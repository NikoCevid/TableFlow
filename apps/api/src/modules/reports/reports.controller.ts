import { Controller, Get, Inject, Query } from '@nestjs/common';
import {
  type AnalyticsQuery,
  type AnalyticsView,
  type AuditPage,
  type AuditQuery,
  analyticsQuerySchema,
  analyticsViewSchema,
  auditPageSchema,
  auditQuerySchema,
} from '@tableflow/validation';
import type { StaffPrincipal } from '../../common/http/request-context.ts';
import { ZodPipe } from '../../common/http/zod.pipe.ts';
import { RateLimit } from '../../common/security/rate-limit.decorator.ts';
import { CurrentPrincipal, RequirePermission } from '../../common/security/policies.ts';
import { ApiDoc } from '../../openapi/api-doc.decorator.ts';
import { AnalyticsService } from './analytics.service.ts';
import { AuditLogService } from './audit-log.service.ts';

@Controller('venues/:venueId/analytics')
export class AnalyticsController {
  constructor(@Inject(AnalyticsService) private readonly analytics: AnalyticsService) {}

  @Get()
  @RequirePermission('analytics.read')
  @RateLimit({ rule: 'reportReadPerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    tag: 'reports',
    summary:
      'Basic analytics over business days (inclusive, at most 92): orders, informative totals, top products, busy hours. Not a receipt or turnover report.',
    query: analyticsQuerySchema,
    response: analyticsViewSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED'],
  })
  get(
    @CurrentPrincipal() principal: StaffPrincipal,
    @Query(new ZodPipe(analyticsQuerySchema)) query: AnalyticsQuery,
  ): Promise<AnalyticsView> {
    return this.analytics.get(principal, query);
  }
}

@Controller('venues/:venueId/audit')
export class AuditLogController {
  constructor(@Inject(AuditLogService) private readonly audit: AuditLogService) {}

  @Get()
  @RequirePermission('audit.read')
  @RateLimit({ rule: 'reportReadPerUser', by: 'user', onLimiterFailure: 'open' })
  @ApiDoc({
    tag: 'reports',
    summary:
      'The venue audit log, newest first (cursor). `action` is an action or a family (`product`); dates are local days of the venue.',
    query: auditQuerySchema,
    response: auditPageSchema,
    errors: ['NOT_FOUND', 'FORBIDDEN', 'VALIDATION_FAILED'],
  })
  list(
    @CurrentPrincipal() principal: StaffPrincipal,
    @Query(new ZodPipe(auditQuerySchema)) query: AuditQuery,
  ): Promise<AuditPage> {
    return this.audit.list(principal, query);
  }
}

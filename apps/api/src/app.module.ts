import {
  type DynamicModule,
  Global,
  Inject,
  Module,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { APP_FILTER, APP_GUARD, DiscoveryModule } from '@nestjs/core';
import type { Env } from '@tableflow/config';
import { type PrismaClient, createPrismaClient } from '@tableflow/database';
import { Redis } from 'ioredis';
import { type Clock, systemClock } from './common/clock.ts';
import {
  type ErrorReporter,
  SentryErrorReporter,
  noopErrorReporter,
} from '@tableflow/shared/error-reporting';
import { AllExceptionsFilter } from './common/errors/all-exceptions.filter.ts';
import { OriginGuard } from './common/guards/origin.guard.ts';
import { PolicyGuard } from './common/guards/policy.guard.ts';
import { RateLimitGuard } from './common/guards/rate-limit.guard.ts';
import { SessionGuard } from './common/guards/session.guard.ts';
import {
  CLOCK,
  EMAIL_PROVIDER,
  ENV,
  ERROR_REPORTER,
  LOGGER,
  METRICS,
  PRISMA,
  RATE_LIMITER,
  RATE_LIMITS,
  REDIS,
  STORAGE_PROVIDER,
} from './common/tokens.ts';
import { AuditService } from './infra/audit/audit.service.ts';
import { BackgroundTasks } from './infra/background-tasks.service.ts';
import { Db } from './infra/db/db.service.ts';
import { ConsoleEmailProvider } from './infra/email/console-email-provider.ts';
import { SmtpEmailProvider } from './infra/email/smtp-email-provider.ts';
import { ApiMetrics } from './infra/metrics/metrics.ts';
import type { EmailProvider } from './infra/email/email-provider.ts';
import { InMemoryEmailProvider } from './infra/email/in-memory-email-provider.ts';
import { Mailer } from './infra/email/mailer.service.ts';
import { type AppLogger, createLogger } from './infra/logging/logger.ts';
import {
  DEFAULT_RATE_LIMITS,
  type RateLimiter,
  type RateLimits,
} from './infra/rate-limit/rate-limiter.ts';
import { RedisRateLimiter } from './infra/rate-limit/redis-rate-limiter.ts';
import { InMemoryStorageProvider } from './infra/storage/in-memory-storage-provider.ts';
import { LocalStorageProvider } from './infra/storage/local-storage-provider.ts';
import { S3StorageProvider } from './infra/storage/s3-storage-provider.ts';
import type { StorageProvider } from './infra/storage/storage-provider.ts';
import { AuthController } from './modules/auth/auth.controller.ts';
import { AuthService } from './modules/auth/auth.service.ts';
import { SecurityNotices } from './modules/auth/security-notices.service.ts';
import { MfaService } from './modules/auth/mfa.service.ts';
import { PasswordService } from './modules/auth/password.service.ts';
import { SessionService } from './modules/auth/session.service.ts';
import { CatalogImagesService } from './modules/catalog/catalog-images.service.ts';
import { CatalogImportService } from './modules/catalog/catalog-import.service.ts';
import { PlatformCatalogController } from './modules/catalog/catalog.controller.ts';
import { CatalogService } from './modules/catalog/catalog.service.ts';
import { GuestSessionService } from './modules/guest/guest-session.service.ts';
import { GuestController } from './modules/guest/guest.controller.ts';
import {
  FloorPlansController,
  PlatformFloorPlansController,
} from './modules/floor-plans/floor-plans.controller.ts';
import { FloorPlansService } from './modules/floor-plans/floor-plans.service.ts';
import { HealthController } from './modules/health/health.controller.ts';
import {
  MembersController,
  PlatformMembersController,
} from './modules/members/members.controller.ts';
import { MembersService } from './modules/members/members.service.ts';
import { MediaController } from './modules/media/media.controller.ts';
import { MediaService } from './modules/media/media.service.ts';
import { CategoriesService } from './modules/menu/categories.service.ts';
import {
  CategoriesController,
  ModifierGroupsController,
  ProductsController,
  StaffMenuController,
} from './modules/menu/menu.controller.ts';
import { MenuService } from './modules/menu/menu.service.ts';
import { PlatformMenuController } from './modules/menu/menu-copy.controller.ts';
import { MenuCopyService } from './modules/menu/menu-copy.service.ts';
import { ModifiersService } from './modules/menu/modifiers.service.ts';
import { ProductsService } from './modules/menu/products.service.ts';
import { GuestOrdersController } from './modules/orders/guest-orders.controller.ts';
import { GuestOrdersService } from './modules/orders/guest-orders.service.ts';
import { EventsController } from './modules/events/events.controller.ts';
import { EventsService } from './modules/events/events.service.ts';
import { OrdersController } from './modules/orders/orders.controller.ts';
import { KitchenController } from './modules/kitchen/kitchen.controller.ts';
import { DeviceAuthController, DevicesController } from './modules/devices/devices.controller.ts';
import { DeviceSessionService } from './modules/devices/device-session.service.ts';
import { DevicesService } from './modules/devices/devices.service.ts';
import { KitchenService } from './modules/kitchen/kitchen.service.ts';
import { OrdersService } from './modules/orders/orders.service.ts';
import { RealtimeService } from './modules/realtime/realtime.service.ts';
import { AnalyticsService } from './modules/reports/analytics.service.ts';
import { AuditLogService } from './modules/reports/audit-log.service.ts';
import { AnalyticsController, AuditLogController } from './modules/reports/reports.controller.ts';
import { TablesController } from './modules/tables/tables.controller.ts';
import { TablesService } from './modules/tables/tables.service.ts';
import { PlatformVenuesController, VenuesController } from './modules/venues/venues.controller.ts';
import { VenuesService } from './modules/venues/venues.service.ts';

/**
 * Everything the application needs from the outside. Only `env` is mandatory;
 * the rest are created from it. Tests pass their own (in-memory email, memory
 * rate limiter, fake clock, a Prisma client for the test database).
 */
export interface AppDependencies {
  readonly env: Env;
  readonly prisma?: PrismaClient;
  /** Pass `null` to run without Redis (tests); /ready then reports Redis as failed. */
  readonly redis?: Redis | null;
  readonly logger?: AppLogger;
  /** Prometheus metrics of this app instance (a fresh registry per app). */
  readonly metrics?: ApiMetrics;
  /** Where unexpected errors are reported (Sentry when SENTRY_DSN is set; A-174). */
  readonly errorReporter?: ErrorReporter;
  readonly clock?: Clock;
  readonly rateLimiter?: RateLimiter;
  readonly rateLimits?: RateLimits;
  readonly emailProvider?: EmailProvider;
  readonly storageProvider?: StorageProvider;
}

interface Owned {
  prisma?: PrismaClient;
  redis?: Redis;
}

const OWNED = Symbol('OWNED');

function errorReporterFor(env: Env, logger: AppLogger): ErrorReporter {
  if (env.sentryDsn === undefined) return noopErrorReporter;
  return new SentryErrorReporter({
    dsn: env.sentryDsn,
    service: 'tableflow-api',
    environment: env.appEnv,
    onDropped: (reason) => {
      logger.warn({ reason }, 'error report not delivered');
    },
  });
}

function emailProviderFor(env: Env, logger: AppLogger): EmailProvider {
  switch (env.emailProvider) {
    case 'console':
      return new ConsoleEmailProvider(logger);
    case 'memory':
      return new InMemoryEmailProvider();
    case 'smtp':
      if (env.smtp === undefined) throw new Error('SMTP settings are missing');
      return new SmtpEmailProvider(env.smtp, logger);
  }
}

/**
 * The rate limits of this deployment: the defaults, with the entries of
 * RATE_LIMIT_OVERRIDES replacing individual rules. A name that is not a rule
 * stops the application: a typo must not silently leave a default in place.
 */
export function rateLimitsFor(env: Env): RateLimits {
  const limits: Record<string, RateLimits[keyof RateLimits]> = { ...DEFAULT_RATE_LIMITS };
  for (const [name, rule] of Object.entries(env.rateLimitOverrides)) {
    if (!Object.hasOwn(DEFAULT_RATE_LIMITS, name)) {
      throw new Error(`RATE_LIMIT_OVERRIDES names an unknown rate limit rule: ${name}`);
    }
    limits[name] = rule;
  }
  return limits as unknown as RateLimits;
}

/** Repository root: relative storage directories do not depend on the working directory. */
const REPOSITORY_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

function storageProviderFor(env: Env): StorageProvider {
  switch (env.storageProvider) {
    case 'local':
      return new LocalStorageProvider(resolve(REPOSITORY_ROOT, env.storageLocalDir));
    case 'memory':
      return new InMemoryStorageProvider();
    case 's3': {
      if (env.s3 === undefined) throw new Error('S3 settings are missing');
      return new S3StorageProvider(env.s3);
    }
  }
}

/** Closes what the module created itself (never what the caller passed in). */
class ResourceCloser implements OnApplicationShutdown {
  constructor(
    @Inject(OWNED) private readonly owned: Owned,
    @Inject(BackgroundTasks) private readonly background: BackgroundTasks,
    @Inject(ERROR_REPORTER) private readonly errors: ErrorReporter,
  ) {}

  async onApplicationShutdown(): Promise<void> {
    await this.background.drain();
    await this.errors.flush();
    await this.owned.prisma?.$disconnect();
    this.owned.redis?.disconnect();
  }
}

@Global()
@Module({})
class InfraModule {
  static register(deps: AppDependencies): DynamicModule {
    const owned: Owned = {};
    const logger = deps.logger ?? createLogger(deps.env.logLevel);

    let prisma = deps.prisma;
    if (prisma === undefined) {
      prisma = createPrismaClient({ connectionString: deps.env.databaseUrl });
      owned.prisma = prisma;
    }

    let redis: Redis | undefined;
    if (deps.redis === undefined) {
      redis = new Redis(deps.env.redisUrl, {
        maxRetriesPerRequest: 2,
        enableOfflineQueue: false,
        lazyConnect: false,
        // A stalled Redis must turn into an error quickly: the rate limiter
        // then fails open or closed as each route declares, instead of every
        // request hanging behind it.
        connectTimeout: 2000,
        commandTimeout: 1000,
      });
      // Without a listener an unreachable Redis would crash the process. Rate
      // limiting and /ready report the outage instead.
      redis.on('error', (error: Error) => {
        logger.warn({ err: error }, 'redis connection error');
      });
      owned.redis = redis;
    } else if (deps.redis !== null) {
      redis = deps.redis;
    }

    const clock = deps.clock ?? systemClock;
    let rateLimiter = deps.rateLimiter;
    if (rateLimiter === undefined) {
      if (redis === undefined)
        throw new Error('A rate limiter must be provided when Redis is disabled');
      rateLimiter = new RedisRateLimiter(redis);
    }

    return {
      module: InfraModule,
      providers: [
        { provide: ENV, useValue: deps.env },
        { provide: LOGGER, useValue: logger },
        { provide: METRICS, useValue: deps.metrics ?? new ApiMetrics() },
        {
          provide: ERROR_REPORTER,
          useValue: deps.errorReporter ?? errorReporterFor(deps.env, logger),
        },
        { provide: CLOCK, useValue: clock },
        { provide: PRISMA, useValue: prisma },
        { provide: REDIS, useValue: redis },
        { provide: RATE_LIMITER, useValue: rateLimiter },
        { provide: RATE_LIMITS, useValue: deps.rateLimits ?? rateLimitsFor(deps.env) },
        {
          provide: EMAIL_PROVIDER,
          useValue: deps.emailProvider ?? emailProviderFor(deps.env, logger),
        },
        {
          provide: STORAGE_PROVIDER,
          useValue: deps.storageProvider ?? storageProviderFor(deps.env),
        },
        { provide: OWNED, useValue: owned },
        Db,
        AuditService,
        Mailer,
        BackgroundTasks,
        ResourceCloser,
      ],
      exports: [
        ENV,
        LOGGER,
        METRICS,
        ERROR_REPORTER,
        CLOCK,
        PRISMA,
        REDIS,
        RATE_LIMITER,
        RATE_LIMITS,
        EMAIL_PROVIDER,
        STORAGE_PROVIDER,
        Db,
        AuditService,
        Mailer,
        BackgroundTasks,
      ],
    };
  }
}

@Module({})
export class AppModule {
  static register(deps: AppDependencies): DynamicModule {
    return {
      module: AppModule,
      imports: [InfraModule.register(deps), DiscoveryModule],
      controllers: [
        HealthController,
        AuthController,
        VenuesController,
        PlatformVenuesController,
        MembersController,
        PlatformMembersController,
        PlatformMenuController,
        PlatformCatalogController,
        TablesController,
        FloorPlansController,
        PlatformFloorPlansController,
        MediaController,
        StaffMenuController,
        CategoriesController,
        ProductsController,
        ModifierGroupsController,
        OrdersController,
        KitchenController,
        DevicesController,
        DeviceAuthController,
        EventsController,
        AnalyticsController,
        AuditLogController,
        GuestController,
        GuestOrdersController,
      ],
      providers: [
        PasswordService,
        SessionService,
        MfaService,
        AuthService,
        SecurityNotices,
        VenuesService,
        MembersService,
        TablesService,
        FloorPlansService,
        MediaService,
        MenuService,
        MenuCopyService,
        CatalogService,
        CatalogImagesService,
        CatalogImportService,
        CategoriesService,
        ProductsService,
        ModifiersService,
        GuestOrdersService,
        OrdersService,
        KitchenService,
        DevicesService,
        DeviceSessionService,
        EventsService,
        AnalyticsService,
        AuditLogService,
        RealtimeService,
        GuestSessionService,
        { provide: APP_FILTER, useClass: AllExceptionsFilter },
        // ORDER MATTERS: guards run in the order they are registered.
        { provide: APP_GUARD, useClass: OriginGuard },
        { provide: APP_GUARD, useClass: SessionGuard },
        { provide: APP_GUARD, useClass: RateLimitGuard },
        { provide: APP_GUARD, useClass: PolicyGuard },
      ],
    };
  }
}

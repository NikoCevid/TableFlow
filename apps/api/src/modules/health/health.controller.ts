import { Controller, Get, Inject, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { Redis } from 'ioredis';
import { Public } from '../../common/security/policies.ts';
import { LOGGER, REDIS } from '../../common/tokens.ts';
import { Db } from '../../infra/db/db.service.ts';
import type { AppLogger } from '../../infra/logging/logger.ts';
import { ApiDoc } from '../../openapi/api-doc.decorator.ts';

type CheckStatus = 'ok' | 'fail';

@Controller()
export class HealthController {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(REDIS) private readonly redis: Redis | undefined,
    @Inject(LOGGER) private readonly logger: AppLogger,
  ) {}

  /** Liveness: the process is up. Touches no dependency, so a database outage does not restart the pod. */
  @Get('health')
  @Public()
  @ApiDoc({ tag: 'health', summary: 'Liveness probe' })
  health(): { status: 'ok' } {
    return { status: 'ok' };
  }

  /** Readiness: can this instance serve traffic? Checks PostgreSQL and Redis. */
  @Get('ready')
  @Public()
  @ApiDoc({ tag: 'health', summary: 'Readiness probe (PostgreSQL and Redis)' })
  async ready(@Res({ passthrough: true }) res: Response): Promise<{
    status: 'ok' | 'unavailable';
    checks: { postgres: CheckStatus; redis: CheckStatus };
  }> {
    const [postgres, redis] = await Promise.all([
      this.check('postgres', () => this.db.ping()),
      this.check('redis', async () => {
        if (this.redis === undefined) throw new Error('Redis is not configured');
        await this.redis.ping();
      }),
    ]);
    const ready = postgres === 'ok' && redis === 'ok';
    if (!ready) res.status(503);
    // Component names only: no hostnames, versions or error text for an anonymous caller.
    return { status: ready ? 'ok' : 'unavailable', checks: { postgres, redis } };
  }

  private async check(name: string, probe: () => Promise<void>): Promise<CheckStatus> {
    try {
      await Promise.race([
        probe(),
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => {
            reject(new Error('timeout'));
          }, 2000).unref();
        }),
      ]);
      return 'ok';
    } catch (error) {
      this.logger.error({ dependency: name, err: error }, 'readiness check failed');
      return 'fail';
    }
  }
}

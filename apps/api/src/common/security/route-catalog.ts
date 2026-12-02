import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import { ALLOW_DEVICE_KEY, ALLOW_PENDING_MFA_KEY, POLICY_KEY, type Policy } from './policies.ts';
import { RATE_LIMIT_KEY, type RateLimitSpec } from './rate-limit.decorator.ts';

export interface RouteInfo {
  readonly method: string;
  /** Path relative to the global prefix, Express style (`/venues/:venueId/members`). */
  readonly path: string;
  readonly controller: string;
  readonly handler: string;
  readonly policy: Policy | undefined;
  readonly allowPendingMfa: boolean;
  /** A paired kitchen device may use it too (@AllowDevice, A-205 phase 2e). */
  readonly allowDevice: boolean;
  readonly rateLimits: readonly RateLimitSpec[];
}

function joinPath(...parts: string[]): string {
  const joined = parts
    .flatMap((part) => part.split('/'))
    .filter((segment) => segment !== '')
    .join('/');
  return `/${joined}`;
}

/**
 * Every HTTP route of the application with its access policy, read from the
 * same metadata the guards use. Used at start-up (a route without a policy is
 * reported) and by the tests that enforce policy coverage and tenant isolation.
 */
export function listRoutes(app: INestApplication): RouteInfo[] {
  const discovery = app.get(DiscoveryService);
  const scanner = app.get(MetadataScanner);
  const reflector = app.get(Reflector);
  const routes: RouteInfo[] = [];

  for (const wrapper of discovery.getControllers()) {
    const instance = wrapper.instance as object | null | undefined;
    if (instance === undefined || instance === null) continue;
    const prototype = Object.getPrototypeOf(instance) as object;
    const controllerPath = Reflect.getMetadata(PATH_METADATA, wrapper.metatype as object) as
      string | string[] | undefined;
    const prefixes = Array.isArray(controllerPath) ? controllerPath : [controllerPath ?? ''];

    for (const methodName of scanner.getAllMethodNames(prototype)) {
      const handler = (prototype as Record<string, unknown>)[methodName];
      if (typeof handler !== 'function') continue;
      const requestMethod = Reflect.getMetadata(METHOD_METADATA, handler) as
        RequestMethod | undefined;
      if (requestMethod === undefined) continue;
      const handlerPath = Reflect.getMetadata(PATH_METADATA, handler) as
        string | string[] | undefined;
      const paths = Array.isArray(handlerPath) ? handlerPath : [handlerPath ?? ''];

      for (const prefix of prefixes) {
        for (const path of paths) {
          routes.push({
            method: RequestMethod[requestMethod],
            path: joinPath(prefix, path),
            controller: (wrapper.metatype as { name?: string } | undefined)?.name ?? 'unknown',
            handler: methodName,
            policy: reflector.get<Policy | undefined>(POLICY_KEY, handler),
            allowPendingMfa:
              reflector.get<boolean | undefined>(ALLOW_PENDING_MFA_KEY, handler) === true,
            allowDevice: reflector.get<boolean | undefined>(ALLOW_DEVICE_KEY, handler) === true,
            rateLimits: reflector.get<RateLimitSpec[] | undefined>(RATE_LIMIT_KEY, handler) ?? [],
          });
        }
      }
    }
  }
  return routes.sort((a, b) => `${a.path} ${a.method}`.localeCompare(`${b.path} ${b.method}`));
}

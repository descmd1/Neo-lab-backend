import type { INestApplication } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { ACCESS_METADATA, type AccessRequirement } from '../../src/platform/http/access.js';

export interface DiscoveredRoute {
  /** e.g. "PATCH /staff/:id" */
  key: string;
  method: string;
  path: string;
  access: AccessRequirement | undefined;
}

const METHODS: Record<number, string> = {
  0: 'GET',
  1: 'POST',
  2: 'PUT',
  3: 'DELETE',
  4: 'PATCH',
  5: 'ALL',
  6: 'OPTIONS',
  7: 'HEAD',
};

const join = (...parts: (string | undefined)[]): string =>
  '/' +
  parts
    .filter((p): p is string => p !== undefined && p !== '' && p !== '/')
    .map((p) => p.replace(/^\/+|\/+$/g, ''))
    .join('/');

/**
 * Every HTTP route registered in the running application, with the access rule it declares.
 * Read from Nest's own metadata, so a route added anywhere shows up here automatically.
 */
export function discoverRoutes(app: INestApplication): DiscoveredRoute[] {
  const routes: DiscoveredRoute[] = [];
  for (const module of app.get(ModulesContainer).values()) {
    for (const wrapper of module.controllers.values()) {
      const metatype = wrapper.metatype as (new () => object) | null;
      if (metatype === null) continue;
      const base = Reflect.getMetadata('path', metatype) as string | string[] | undefined;
      const classAccess = Reflect.getMetadata(ACCESS_METADATA, metatype) as
        AccessRequirement | undefined;
      const proto = metatype.prototype as Record<string, unknown>;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const handler = proto[name];
        if (typeof handler !== 'function' || name === 'constructor') continue;
        const verb = Reflect.getMetadata('method', handler) as number | undefined;
        if (verb === undefined) continue;
        const sub = Reflect.getMetadata('path', handler) as string | undefined;
        const path = join(Array.isArray(base) ? base[0] : base, sub);
        const method = METHODS[verb] ?? String(verb);
        routes.push({
          key: `${method} ${path}`,
          method,
          path,
          access:
            (Reflect.getMetadata(ACCESS_METADATA, handler) as AccessRequirement | undefined) ??
            classAccess,
        });
      }
    }
  }
  return routes.sort((a, b) => a.key.localeCompare(b.key));
}

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { BrandChangeResponse, BrandKitsResponse } from '@social-autopilot/core';
import { createBrandKitBodySchema } from '@social-autopilot/core';
import { brandKitsView, startOwnBrandKit, switchBrand } from './brand.js';
import type { Runtime } from './runtime.js';

/**
 * The brand kits of the data folder (issue #45), for the dashboard:
 *
 * - `GET /brands`: the kits, the active one, and whether the header can switch.
 * - `POST /brands`: "Start your brand" on the Set up page: a blank kit, made active.
 * - `POST /brands/active`: the header's switch.
 *
 * A change applies when the local app has started again on the new brand, which it does by
 * itself in a few seconds (`applies: restarting`); elsewhere after a restart.
 */
export interface BrandRoutesDeps {
  list(): Promise<BrandKitsResponse>;
  create(body: unknown): Promise<BrandChangeResponse>;
  activate(slug: string): Promise<BrandChangeResponse>;
}

const activateBodySchema = z.object({ slug: z.string().min(1).max(48) }).strict();

export function brandRoutesDeps(runtime: Runtime): BrandRoutesDeps {
  return {
    list: () => brandKitsView(runtime),
    async create(body) {
      const created = await startOwnBrandKit(runtime, createBrandKitBodySchema.parse(body ?? {}));
      return {
        slug: created.slug,
        name: created.name,
        dir: created.dir,
        applies: created.applies,
        note: created.note,
      };
    },
    async activate(slug) {
      const brand = await switchBrand(runtime, slug);
      return {
        slug: brand.slug,
        name: brand.name,
        dir: brand.dir,
        applies: brand.applies,
        note: brand.note,
      };
    },
  };
}

export function registerBrandRoutes(app: FastifyInstance, deps: BrandRoutesDeps): void {
  app.get('/brands', async () => deps.list());
  app.post('/brands', async (request, reply) =>
    reply.code(201).send(await deps.create(request.body)),
  );
  app.post('/brands/active', async (request) => {
    const { slug } = activateBodySchema.parse(request.body ?? {});
    return deps.activate(slug);
  });
}

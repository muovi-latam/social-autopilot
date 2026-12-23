import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { BudgetStatus, PostListResponse, PostSummary } from '@social-autopilot/core';

/** What the HTTP layer needs from storage; the database implements it in repository.ts. */
export interface AppDeps {
  ping(): Promise<void>;
  listPosts(): Promise<PostSummary[]>;
  /** This week's budget for a brand, or null when the brand does not exist. */
  getBudget(brandId: string): Promise<BudgetStatus | null>;
}

const budgetQuerySchema = z.object({ brandId: z.string().uuid() });

export function buildApp(deps: AppDeps, options: { logger?: boolean } = {}): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? false });

  app.get('/health', async (_request, reply) => {
    try {
      await deps.ping();
      return { status: 'ok', database: 'up' };
    } catch (error) {
      app.log.error(error, 'health check: database unreachable');
      return reply.code(503).send({ status: 'degraded', database: 'down' });
    }
  });

  app.get('/posts', async (): Promise<PostListResponse> => ({ posts: await deps.listPosts() }));

  app.get('/budget', async (request, reply) => {
    const query = budgetQuerySchema.safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: 'brandId (uuid) is required' });
    const budget = await deps.getBudget(query.data.brandId);
    if (!budget) return reply.code(404).send({ error: 'brand not found' });
    return budget;
  });

  return app;
}

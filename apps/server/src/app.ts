import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type { PostListResponse, PostSummary } from '@social-autopilot/core';

/** What the HTTP layer needs from storage; the database implements it in repository.ts. */
export interface AppDeps {
  ping(): Promise<void>;
  listPosts(): Promise<PostSummary[]>;
}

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

  return app;
}

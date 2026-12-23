import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { PostRendersResponse, RenderSet } from '@social-autopilot/core';
import { renderRequestBodySchema } from '@social-autopilot/core';
import { parseRange, sendFile } from '../media/routes.js';
import { StoreError } from '../store/errors.js';
import type { OpenedRender } from './renderer.js';

/** What the render routes need; repository.ts builds it from the renderer and the store. */
export interface RenderRoutesDeps {
  /** Every render set of the post, newest first, and the render cost per version; null: no post. */
  list(postId: string): Promise<PostRendersResponse | null>;
  /** Queues a render of the post's latest version. */
  queue(postId: string, requestedBy: string): Promise<RenderSet>;
  fileSize(fileId: string): Promise<number | null>;
  open(fileId: string, range?: { start: number; end?: number }): Promise<OpenedRender | null>;
}

const idParamsSchema = z.object({ id: z.string().uuid() });

export function registerRenderRoutes(app: FastifyInstance, deps: RenderRoutesDeps): void {
  app.get('/posts/:id/renders', async (request) => {
    const { id } = idParamsSchema.parse(request.params);
    const found = await deps.list(id);
    if (!found) throw new StoreError('not_found', `post ${id} not found`);
    return found;
  });

  /**
   * Renders the post's latest version again (after a failure, or once a photo was uploaded).
   * 202 with the queued set; the worker renders it on its next sweep. When that version already
   * has a render queued or running, that one is returned.
   */
  app.post('/posts/:id/render', async (request, reply) => {
    const { id } = idParamsSchema.parse(request.params);
    const body = renderRequestBodySchema.parse(request.body ?? {});
    const render = await deps.queue(id, body.requestedBy);
    return reply.code(202).send({ render });
  });

  /** A rendered file, with the same safe headers as the library's files (media/routes.ts). */
  app.get('/renders/:id/file', async (request, reply) => {
    const { id } = idParamsSchema.parse(request.params);
    const size = await deps.fileSize(id);
    if (size === null) throw new StoreError('not_found', `render ${id} not found`);
    const range = parseRange(request.headers.range, size);
    if (range === 'invalid') {
      return reply.code(416).header('content-range', `bytes */${size}`).send();
    }
    return sendFile(reply, await deps.open(id, range ?? undefined), { range: !!range });
  });
}

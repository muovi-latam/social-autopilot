import type { Runtime } from '../runtime.js';

/**
 * Rendering post versions (issue #9): every RENDER_SWEEP_CRON tick, the worker polls the video
 * generation jobs that are still running, then renders the queued versions (a new version is
 * queued by the database when it is written; `POST /posts/:id/render` queues one again).
 */
export const RENDER_POSTS_QUEUE = 'render-posts';

export async function runRenderPosts(runtime: Pick<Runtime, 'renderer'>): Promise<void> {
  await runtime.renderer.sweep();
}

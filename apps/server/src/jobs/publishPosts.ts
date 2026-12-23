import type { Runtime } from '../runtime.js';

/**
 * Publishing (issue #12): every PUBLISH_SWEEP_CRON tick the worker publishes the due posts in API
 * mode. Does nothing while PUBLISHING_ENABLED is off (the default) or the API mode is not set up.
 */
export const PUBLISH_POSTS_QUEUE = 'publish-posts';

export async function runPublishPosts(runtime: Pick<Runtime, 'publisher'>): Promise<void> {
  await runtime.publisher.sweep();
}

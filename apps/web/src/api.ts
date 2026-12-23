import type { PostSummary } from '@social-autopilot/core';
import { postListResponseSchema } from '@social-autopilot/core';

export async function fetchPosts(signal?: AbortSignal): Promise<PostSummary[]> {
  const response = await fetch('/api/posts', { signal });
  if (!response.ok) throw new Error(`GET /posts failed with ${response.status}`);
  return postListResponseSchema.parse(await response.json()).posts;
}

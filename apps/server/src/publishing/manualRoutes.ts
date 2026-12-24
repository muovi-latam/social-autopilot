import type { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type {
  PostDetail,
  PostingKit,
  NotPostedResponse,
  PostingHistoryResponse,
  PublicationResponse,
  ScheduledElsewhereResponse,
  ToPostResponse,
} from '@social-autopilot/core';
import { isWeekStart, toPostQuerySchema, weekArchiveQuerySchema } from '@social-autopilot/core';
import type { PlatformLimits } from '../drafts/platformLimits.js';
import { StoreError } from '../store/errors.js';
import { buildPostingKit } from './kit.js';
import type { ManualPosting } from './manual.js';
import { weekArchiveEntries, weekArchiveName, weekRange } from './weekArchive.js';
import { buildZip } from './zip.js';
import { zipStream } from './zipStream.js';

/**
 * Posting by hand (issue #13): the "To post" queue, the kit of a post (with its files to
 * download, one by one or as a zip), and mark as posted, undo, not posted. Issue #46 adds the
 * week's zip and mark as scheduled (in the platform's own tool) and its undo.
 *
 * TODO(auth): `postedBy` / `by` are taken from the body as given, like every name in this API.
 */
export interface PostingRoutesDeps {
  brandId: string;
  timeZone: string;
  posting: ManualPosting;
  getPost(postId: string): Promise<PostDetail | null>;
  limits(): PlatformLimits | null;
  /** A rendered file, whole. */
  openFile(fileId: string): Promise<{ body: Readable; contentType: string } | null>;
  /** The largest zip the server builds in memory. */
  maxArchiveBytes?: number;
}

const idParamsSchema = z.object({ id: z.string().uuid() });
const fileParamsSchema = z.object({ id: z.string().uuid(), fileId: z.string().uuid() });
const DEFAULT_MAX_ARCHIVE = 300 * 1024 * 1024;

async function readAll(body: Readable, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buffer.length;
    if (size > limit) {
      body.destroy();
      throw new StoreError(
        'invalid',
        'the files are too large for one zip: download them one by one',
      );
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

export function registerPostingRoutes(app: FastifyInstance, deps: PostingRoutesDeps): void {
  const requirePost = async (id: string) => {
    const post = await deps.getPost(id);
    if (!post || post.brandId !== deps.brandId) {
      throw new StoreError('not_found', `post ${id} not found`);
    }
    return post;
  };
  const kitOf = async (id: string): Promise<PostingKit> => {
    const kit = buildPostingKit({
      post: await requirePost(id),
      timeZone: deps.timeZone,
      limits: deps.limits(),
    });
    if (!kit) throw new StoreError('not_found', `post ${id} has no version`);
    return kit;
  };
  const respond = async (id: string, publication: PublicationResponse['publication']) => ({
    publication,
    post: await requirePost(id),
  });

  /** Posts to be posted by hand: overdue ones of the last 14 days, then the next `days` days. */
  app.get('/to-post', async (request): Promise<ToPostResponse> => {
    const query = toPostQuerySchema.parse(request.query ?? {});
    const { now, items } = await deps.posting.queue(deps.brandId, query.days);
    return { now: now.toISOString(), timezone: deps.timeZone, items };
  });

  app.get('/posts/:id/kit', async (request) => {
    const { id } = idParamsSchema.parse(request.params);
    return kitOf(id);
  });

  /** One file of the kit, as a download with its kit name. */
  app.get('/posts/:id/kit/files/:fileId', async (request, reply) => {
    const { id, fileId } = fileParamsSchema.parse(request.params);
    const kit = await kitOf(id);
    const file = kit.files.find((f) => f.fileId === fileId);
    if (!file) throw new StoreError('not_found', `file ${fileId} is not in the kit of post ${id}`);
    const opened = await deps.openFile(fileId);
    if (!opened) throw new StoreError('not_found', `file ${fileId} not found`);
    return reply
      .header('content-type', opened.contentType)
      .header('x-content-type-options', 'nosniff')
      .header('content-disposition', `attachment; filename="${file.name}"`)
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('cache-control', 'private, no-store')
      .send(opened.body);
  });

  /** Every file of the kit in one zip (only when there is more than one). */
  app.get('/posts/:id/kit/archive', async (request, reply) => {
    const { id } = idParamsSchema.parse(request.params);
    const kit = await kitOf(id);
    if (!kit.archiveName) {
      throw new StoreError('not_found', `the kit of post ${id} has fewer than two files`);
    }
    let budget = deps.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE;
    const entries = [];
    for (const file of kit.files) {
      const opened = await deps.openFile(file.fileId);
      if (!opened) throw new StoreError('not_found', `file ${file.fileId} not found`);
      const data = await readAll(opened.body, budget);
      budget -= data.length;
      entries.push({ name: file.name, data });
    }
    return reply
      .header('content-type', 'application/zip')
      .header('x-content-type-options', 'nosniff')
      .header('content-disposition', `attachment; filename="${kit.archiveName}"`)
      .header('cache-control', 'private, no-store')
      .send(buildZip(entries));
  });

  /**
   * Everything to post by hand in the brand's week, in one zip streamed as it is written:
   * per day, post and platform, the rendered files and a text file (weekArchive.ts).
   */
  app.get('/to-post/week-archive', async (request, reply) => {
    const { weekStart } = weekArchiveQuerySchema.parse(request.query ?? {});
    if (!isWeekStart(weekStart)) throw new StoreError('invalid', `${weekStart} is not a Monday`);
    const items = await deps.posting.inRange(deps.brandId, weekRange(weekStart, deps.timeZone));
    const posts = [];
    for (const item of items) {
      const post = await deps.getPost(item.postId);
      if (post && post.brandId === deps.brandId) posts.push({ item, post });
    }
    if (posts.length === 0) {
      throw new StoreError('not_found', `nothing to post by hand in the week of ${weekStart}`);
    }
    const missing = new Set<string>();
    const archive = weekArchiveEntries({
      weekStart,
      timeZone: deps.timeZone,
      posts,
      limits: deps.limits(),
      async openFile(fileId) {
        const opened = await deps.openFile(fileId);
        if (!opened) throw new Error(`file ${fileId} not found`);
        return opened.body;
      },
    });
    // Every file must open before the first byte goes out: a missing one is a 404, not a cut zip.
    for (const file of archive.kits.flatMap((k) => k.files)) {
      const opened = await deps.openFile(file.fileId);
      if (!opened) missing.add(file.fileId);
      else opened.body.destroy();
    }
    if (missing.size > 0) {
      throw new StoreError(
        'not_found',
        `${missing.size} rendered file(s) of that week are missing`,
      );
    }
    return reply
      .header('content-type', 'application/zip')
      .header('x-content-type-options', 'nosniff')
      .header('content-disposition', `attachment; filename="${weekArchiveName(weekStart)}"`)
      .header('cache-control', 'private, no-store')
      .send(zipStream(archive.entries));
  });

  /** What people did (posted, undone, not posted), newest first, and until when to undo. */
  app.get('/posts/:id/posting-history', async (request): Promise<PostingHistoryResponse> => {
    const { id } = idParamsSchema.parse(request.params);
    await requirePost(id);
    return deps.posting.history(id);
  });

  /** Mark as posted. 409 for a version that is not the approved latest one; 400 off-domain link. */
  app.post('/posts/:id/posted', async (request): Promise<PublicationResponse> => {
    const { id } = idParamsSchema.parse(request.params);
    await requirePost(id);
    return respond(id, await deps.posting.markPosted(id, request.body));
  });

  /** Undo "posted" within the window, with a reason; the post goes back to scheduled. */
  app.post('/posts/:id/posted/undo', async (request): Promise<PublicationResponse> => {
    const { id } = idParamsSchema.parse(request.params);
    await requirePost(id);
    return respond(id, await deps.posting.undo(id, request.body));
  });

  /**
   * Mark as scheduled in the platform's own tool, at the date and time set there (brand time
   * zone). 409 for a version that is not the approved latest one; 400 for a past time.
   */
  app.post('/posts/:id/scheduled', async (request): Promise<ScheduledElsewhereResponse> => {
    const { id } = idParamsSchema.parse(request.params);
    await requirePost(id);
    const event = await deps.posting.markScheduled(id, request.body, deps.timeZone);
    return { event, post: await requirePost(id) };
  });

  /** Undo "scheduled" within the window, with a reason; the post goes back to its earlier time. */
  app.post('/posts/:id/scheduled/undo', async (request): Promise<ScheduledElsewhereResponse> => {
    const { id } = idParamsSchema.parse(request.params);
    await requirePost(id);
    const event = await deps.posting.undoScheduled(id, request.body);
    return { event, post: await requirePost(id) };
  });

  /** Not posted, with a reason; the post goes back to draft, off the schedule. */
  app.post('/posts/:id/not-posted', async (request): Promise<NotPostedResponse> => {
    const { id } = idParamsSchema.parse(request.params);
    await requirePost(id);
    const event = await deps.posting.notPosted(id, request.body);
    return { event, post: await requirePost(id) };
  });
}

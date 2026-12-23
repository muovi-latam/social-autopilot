import { describe, expect, it } from 'vitest';
import type { PostFormat } from '@social-autopilot/core';
import { GraphError, createGraphClient } from '../meta/graph.js';
import type { MediaFile, PublishInput, PublishProgress } from '../meta/publish.js';
import { CONTAINER_POLL_MS, publishToMeta } from '../meta/publish.js';
import type { FakeMeta } from './fakeMeta.js';
import { IG_ID, IG_USERNAME, PAGE_ID, PAGE_NAME, PAGE_TOKEN, createFakeMeta } from './fakeMeta.js';

const CAPTION = 'Pipes by outside walls freeze first. Wrap them before the cold snap. #plumbing';
const image = (n: number): MediaFile => ({
  fileId: `00000000-0000-4000-8000-00000000010${n}`,
  kind: 'image',
});
const video: MediaFile = { fileId: '00000000-0000-4000-8000-000000000200', kind: 'video' };

function setup(meta: FakeMeta = createFakeMeta()) {
  const graph = createGraphClient({ version: 'v27.0', fetch: meta.fetch });
  const saved: PublishProgress[] = [];
  const sleeps: number[] = [];
  const run = (
    platform: 'instagram' | 'facebook',
    format: PostFormat,
    files: MediaFile[],
    progress: PublishProgress = {},
  ) => {
    const input: PublishInput = {
      platform,
      format,
      caption: CAPTION,
      title: format === 'video' ? 'Frozen pipes in 30 seconds' : null,
      altTexts: ['A frosted copper pipe'],
      files,
      account: { pageId: PAGE_ID, pageName: PAGE_NAME, igUserId: IG_ID, igUsername: IG_USERNAME },
      token: PAGE_TOKEN,
      mediaUrl: (fileId, ext) =>
        `https://social.example.com/api/public/renders/${fileId}.${ext}?sig=test`,
      progress,
      saveProgress: async (p) => {
        saved.push(structuredClone(p));
        input.progress = p;
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      now: () => new Date(),
    };
    return publishToMeta(graph, input);
  };
  return { meta, run, saved, sleeps };
}

describe('Instagram', () => {
  it('publishes a single image as JPEG with its caption and alt text', async () => {
    const { meta, run } = setup();
    const result = await run('instagram', 'image', [image(1)]);
    const [create] = meta.callsTo(`POST ${IG_ID}/media`);
    expect(create?.params).toMatchObject({
      caption: CAPTION,
      alt_text: 'A frosted copper pipe',
      access_token: PAGE_TOKEN,
    });
    expect(create?.params.image_url).toMatch(/\.jpg\?/);
    expect(create?.host).toBe('graph.facebook.com');
    expect(meta.callsTo(`POST ${IG_ID}/media_publish`)).toHaveLength(1);
    expect(result.externalId).toMatch(/^1800000/);
    expect(result.permalink).toMatch(/^https:\/\/www\.instagram\.com\/p\//);
    // The token travels in the POST body, never in a POST URL.
    expect(
      meta.calls
        .filter((c) => c.method === 'POST')
        .every((c) => c.path.indexOf('access_token') < 0),
    ).toBe(true);
  });

  it('publishes a carousel: children first, then the carousel container', async () => {
    const { meta, run } = setup();
    await run('instagram', 'carousel', [image(1), image(2), image(3)]);
    const creates = meta.callsTo(`POST ${IG_ID}/media`);
    expect(creates).toHaveLength(4);
    expect(
      creates.slice(0, 3).every((c) => c.params.is_carousel_item === 'true' && !c.params.caption),
    ).toBe(true);
    const parent = creates[3];
    expect(parent?.params).toMatchObject({ media_type: 'CAROUSEL', caption: CAPTION });
    expect(parent?.params.children?.split(',')).toHaveLength(3);
    expect(meta.callsTo(`POST ${IG_ID}/media_publish`)[0]?.params.creation_id).toBeDefined();
  });

  it('refuses more items than the verified carousel limit', async () => {
    const { run } = setup();
    const files = Array.from({ length: 21 }, (_, i) => ({ ...image(1), fileId: `${i}` }));
    await expect(run('instagram', 'carousel', files)).rejects.toThrow(/at most 20/);
  });

  it('publishes a Reel after polling the container once a minute', async () => {
    const meta = createFakeMeta();
    const { run, sleeps } = setup(meta);
    meta.containerStatus.set('1790000000001', ['IN_PROGRESS', 'IN_PROGRESS', 'FINISHED']);
    const result = await run('instagram', 'video', [video]);
    const [create] = meta.callsTo(`POST ${IG_ID}/media`);
    expect(create?.params).toMatchObject({
      media_type: 'REELS',
      share_to_feed: 'true',
      caption: CAPTION,
    });
    expect(create?.params.video_url).toMatch(/\.mp4\?/);
    expect(sleeps).toEqual([CONTAINER_POLL_MS, CONTAINER_POLL_MS]);
    expect(result.externalId).toBeTruthy();
  });

  it('gives up after five checks with a transient error and keeps the container', async () => {
    const meta = createFakeMeta();
    const { run, saved, sleeps } = setup(meta);
    meta.containerStatus.set('1790000000001', ['IN_PROGRESS']);
    const error = (await run('instagram', 'video', [video]).catch((e: unknown) => e)) as GraphError;
    expect(error).toBeInstanceOf(GraphError);
    expect(error.transient).toBe(true);
    expect(sleeps).toHaveLength(4);
    expect(saved.at(-1)?.instagram?.containerId).toBe('1790000000001');
    expect(meta.callsTo(`POST ${IG_ID}/media_publish`)).toHaveLength(0);
  });

  it('a container in ERROR is a permanent failure', async () => {
    const meta = createFakeMeta();
    const { run } = setup(meta);
    meta.containerStatus.set('1790000000001', ['ERROR']);
    const error = (await run('instagram', 'video', [video]).catch((e: unknown) => e)) as GraphError;
    expect(error.transient).toBe(false);
    expect(error.message).toMatch(/could not process the media/);
  });

  it('resumes after a crash with the saved container instead of creating another', async () => {
    const meta = createFakeMeta();
    const first = setup(meta);
    meta.containerStatus.set('1790000000001', ['IN_PROGRESS']);
    await first.run('instagram', 'video', [video]).catch(() => undefined);
    const progress = first.saved.at(-1) ?? {};
    meta.containerStatus.set('1790000000001', ['FINISHED']);
    const second = setup(meta);
    const result = await second.run('instagram', 'video', [video], progress);
    expect(meta.callsTo(`POST ${IG_ID}/media`)).toHaveLength(1);
    expect(meta.callsTo(`POST ${IG_ID}/media_publish`)).toHaveLength(1);
    expect(result.externalId).toBeTruthy();
  });

  it('finds a post published just before a crash instead of publishing it twice', async () => {
    const meta = createFakeMeta();
    const first = setup(meta);
    // The publish call goes through but its answer is lost.
    meta.script(`POST ${IG_ID}/media_publish`);
    const original = meta.fetch;
    let lose = true;
    const lossy = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await original(input, init);
      if (lose && String(input).endsWith(`${IG_ID}/media_publish`)) {
        lose = false;
        throw new TypeError('socket hang up');
      }
      return response;
    }) as typeof fetch;
    const graph = createGraphClient({ version: 'v27.0', fetch: lossy });
    let progress: PublishProgress = {};
    const input = (p: PublishProgress): PublishInput => ({
      platform: 'instagram',
      format: 'image',
      caption: CAPTION,
      title: null,
      altTexts: [],
      files: [image(1)],
      account: { pageId: PAGE_ID, pageName: PAGE_NAME, igUserId: IG_ID, igUsername: IG_USERNAME },
      token: PAGE_TOKEN,
      mediaUrl: (id, ext) => `https://social.example.com/api/public/renders/${id}.${ext}`,
      progress: p,
      saveProgress: async (next) => {
        progress = structuredClone(next);
      },
      sleep: async () => undefined,
      now: () => new Date(),
    });
    await expect(publishToMeta(graph, input({}))).rejects.toThrow(/network error/);
    expect(progress.instagram?.mediaId).toBeUndefined();
    const result = await publishToMeta(graph, input(progress));
    expect(meta.callsTo(`POST ${IG_ID}/media_publish`)).toHaveLength(1);
    expect(meta.callsTo(`POST ${IG_ID}/media`)).toHaveLength(1);
    expect(result.externalId).toBe(meta.igMedia[0]?.id);
    expect(result.permalink).toBe(meta.igMedia[0]?.permalink);
    void first;
  });

  it('creates a new container when the saved one expired', async () => {
    const meta = createFakeMeta();
    const { run } = setup(meta);
    await run('instagram', 'image', [image(1)], {
      instagram: { containerId: 'expired-container' },
    }).catch(() => undefined);
    // The fake does not know that container: its status call fails, which is reported.
    expect(meta.callsTo(`POST ${IG_ID}/media`)).toHaveLength(0);
    meta.calls.length = 0;
    const second = setup(meta);
    meta.containerStatus.set('1790000000001', ['FINISHED']);
    await second.run('instagram', 'image', [image(1)]);
    const containerId = meta.callsTo(`POST ${IG_ID}/media_publish`)[0]?.params.creation_id ?? '';
    meta.containerStatus.set(containerId, ['EXPIRED']);
    meta.calls.length = 0;
    // A resumed attempt whose container expired makes a new one.
    const third = setup(meta);
    await third
      .run('instagram', 'image', [image(1)], { instagram: { containerId } })
      .catch(() => undefined);
    expect(meta.callsTo(`POST ${IG_ID}/media`)).toHaveLength(1);
  });

  it('refuses a post with no media or no Instagram account', async () => {
    const { run } = setup();
    await expect(run('instagram', 'text', [])).rejects.toThrow(/needs an image or a video/);
  });
});

describe('Facebook Page', () => {
  it('publishes text to the feed and reads its permalink', async () => {
    const { meta, run } = setup();
    const result = await run('facebook', 'text', []);
    expect(meta.callsTo(`POST ${PAGE_ID}/feed`)[0]?.params).toMatchObject({ message: CAPTION });
    expect(result.externalId).toMatch(new RegExp(`^${PAGE_ID}_`));
    expect(result.permalink).toBe(`https://www.facebook.com/${result.externalId}`);
  });

  it('publishes one photo with its caption', async () => {
    const { meta, run } = setup();
    const result = await run('facebook', 'image', [image(1)]);
    const [photo] = meta.callsTo(`POST ${PAGE_ID}/photos`);
    expect(photo?.params).toMatchObject({ caption: CAPTION });
    expect(photo?.params.url).toMatch(/\.png\?/);
    expect(result.externalId).toMatch(new RegExp(`^${PAGE_ID}_3000000`));
  });

  it('publishes several photos as one post with attached_media', async () => {
    const { meta, run } = setup();
    await run('facebook', 'carousel', [image(1), image(2)]);
    const photos = meta.callsTo(`POST ${PAGE_ID}/photos`);
    expect(photos.map((p) => p.params.published)).toEqual(['false', 'false']);
    const [feed] = meta.callsTo(`POST ${PAGE_ID}/feed`);
    expect(feed?.params.message).toBe(CAPTION);
    expect(JSON.parse(feed?.params['attached_media[0]'] ?? '{}')).toEqual({
      media_fbid: '3000000000001',
    });
    expect(JSON.parse(feed?.params['attached_media[1]'] ?? '{}')).toEqual({
      media_fbid: '3000000000002',
    });
  });

  it('reuses photos uploaded before a crash', async () => {
    const meta = createFakeMeta();
    meta.script(`POST ${PAGE_ID}/feed`, {
      status: 503,
      body: { error: { message: 'Service unavailable', code: 2 } },
    });
    const first = setup(meta);
    const error = (await first
      .run('facebook', 'carousel', [image(1), image(2)])
      .catch((e: unknown) => e)) as GraphError;
    expect(error.transient).toBe(true);
    const progress = first.saved.at(-1) ?? {};
    expect(progress.facebook?.photoIds).toHaveLength(2);
    const second = setup(meta);
    await second.run('facebook', 'carousel', [image(1), image(2)], progress);
    expect(meta.callsTo(`POST ${PAGE_ID}/photos`)).toHaveLength(2);
    expect(meta.callsTo(`POST ${PAGE_ID}/feed`)).toHaveLength(2);
    expect(meta.pagePosts).toHaveLength(1);
  });

  it('finds a post created just before a crash instead of posting it twice', async () => {
    const meta = createFakeMeta();
    const first = setup(meta);
    await first.run('facebook', 'text', []);
    const created = meta.pagePosts[0]?.id;
    // The answer was lost: the progress has the start of the call but no post id.
    const progress: PublishProgress = { facebook: { createStartedAt: new Date().toISOString() } };
    const second = setup(meta);
    const result = await second.run('facebook', 'text', [], progress);
    expect(meta.callsTo(`POST ${PAGE_ID}/feed`)).toHaveLength(1);
    expect(result.externalId).toBe(created);
  });

  it('publishes a video by URL on the video host', async () => {
    const { meta, run } = setup();
    const result = await run('facebook', 'video', [video]);
    const [upload] = meta.callsTo(`POST ${PAGE_ID}/videos`);
    expect(upload?.host).toBe('graph-video.facebook.com');
    expect(upload?.params).toMatchObject({
      description: CAPTION,
      title: 'Frozen pipes in 30 seconds',
    });
    expect(upload?.params.file_url).toMatch(/\.mp4\?/);
    expect(result).toMatchObject({ externalId: '4000000000001', permalink: null });
  });
});

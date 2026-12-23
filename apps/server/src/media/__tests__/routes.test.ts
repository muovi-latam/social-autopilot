import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { MediaItem } from '@social-autopilot/core';
import { describeWithDb, useTestDatabase } from '../../__tests__/helpers/db.js';
import { need, stubModel, toolCallResult } from '../../__tests__/helpers/llm.js';
import { buildApp } from '../../app.js';
import type { DrafterDeps } from '../../drafts/drafter.js';
import { draftTopic, redraftPost, swapSlotMedia } from '../../drafts/drafter.js';
import { loadPlatformLimits } from '../../drafts/platformLimits.js';
import { loadExampleKit } from '../../planner/__tests__/fixtures.js';
import { createRepository } from '../../repository.js';
import type { Runtime } from '../../runtime.js';
import { decideTopic, insertSignal, listPostsForTopics, proposeTopic } from '../../store/index.js';
import { brand } from '../../store/__tests__/fixtures.js';
import { createMediaLibrary } from '../library.js';
import { createLocalMediaStore } from '../localStore.js';
import { DEFAULT_UPLOAD_LIMITS } from '../process.js';
import { MAKE, jpegWithExif, mp4, png } from './files.js';

const getDb = useTestDatabase();
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sa-media-routes-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A multipart/form-data body, built by hand: fields first, then the file. */
function form(fields: Record<string, string>, file?: { name: string; type: string; data: Buffer }) {
  const boundary = `----sa${randomUUID()}`;
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      ),
    );
  }
  if (file) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\n` +
          `Content-Type: ${file.type}\r\n\r\n`,
      ),
      file.data,
      Buffer.from('\r\n'),
    );
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    payload: Buffer.concat(parts),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

async function setup() {
  const db = getDb();
  const b = await brand(db);
  const kit = await loadExampleKit();
  const limits = await loadPlatformLimits();
  const store = createLocalMediaStore(join(dir, randomUUID()));
  const media = createMediaLibrary({
    db,
    store,
    limits: { ...DEFAULT_UPLOAD_LIMITS, maxImageBytes: 300_000, maxVideoBytes: 400_000 },
  });
  const drafter = (model = stubModel().model): DrafterDeps => ({
    db,
    brand: { id: b.id, name: b.name },
    kit,
    limits: () => limits,
    generation: { image: true, video: true },
    model: () => model,
  });
  let model = stubModel().model;
  const runtime = {
    brand: { brand: { id: b.id, slug: b.slug, name: b.name }, kit },
    plan: async () => {
      throw new Error('not used');
    },
    collect: async () => [],
    nextWeekStart: () => '2026-01-12',
    draft: (request) => draftTopic(drafter(model), request),
    redraft: (request) => redraftPost(drafter(model), request),
    media,
    swapSlot: (request) => swapSlotMedia(drafter(), request),
  } as Pick<
    Runtime,
    'brand' | 'plan' | 'collect' | 'nextWeekStart' | 'draft' | 'redraft' | 'media' | 'swapSlot'
  >;
  const policy = { weeklyCapUsd: 5, aiEnabled: true, disabledSteps: [] };
  const app = buildApp(createRepository(db, policy, runtime as Runtime));
  const upload = async (
    file: { name: string; type: string; data: Buffer },
    fields: Record<string, string> = {},
  ) =>
    app.inject({
      method: 'POST',
      url: '/media',
      ...form({ uploadedBy: 'ana@example.com', ...fields }, file),
    });
  return { db, brandId: b.id, app, upload, setModel: (m: typeof model) => (model = m) };
}

describeWithDb('media HTTP API', () => {
  it('reads the type from the bytes, not the name, and stores a file once', async () => {
    const { app, upload } = await setup();
    const data = await png(64, 32);
    const created = await upload(
      { name: 'photo.jpg', type: 'image/jpeg', data },
      { tags: 'Frozen Pipe, winter,,', alt: 'A frozen pipe', description: 'Pipe by the wall' },
    );
    expect(created.statusCode).toBe(201);
    const item = created.json().item as MediaItem;
    expect(item).toMatchObject({
      kind: 'image',
      mime: 'image/png', // what the bytes are, whatever the name said
      width: 64,
      height: 32,
      tags: ['frozen pipe', 'winter'],
      alt: 'A frozen pipe',
      source: 'own',
      peopleVisible: false,
      consent: null,
      usable: true,
      hasThumbnail: true,
      uploadedBy: 'ana@example.com',
    });

    const again = await upload({ name: 'copy.png', type: 'image/png', data });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ duplicate: true, item: { id: item.id } });

    // A text file with a picture's name is refused.
    const fake = await upload({
      name: 'holiday.jpg',
      type: 'image/jpeg',
      data: Buffer.from('<html><script>alert(1)</script></html>'),
    });
    expect(fake.statusCode).toBe(415);
    expect(fake.json().error).toMatch(/not a supported file/);

    const list = await app.inject({ method: 'GET', url: '/media?q=frozen&limit=10' });
    expect(list.json()).toMatchObject({ total: 1, limit: 10, offset: 0, items: [{ id: item.id }] });
  });

  it('refuses incomplete or inconsistent uploads', async () => {
    const { app, upload } = await setup();
    const data = await png();
    const noName = await app.inject({
      method: 'POST',
      url: '/media',
      ...form({}, { name: 'a.png', type: 'image/png', data }),
    });
    expect(noName.statusCode).toBe(400);
    const aiNoModel = await upload(
      { name: 'a.png', type: 'image/png', data },
      { source: 'ai_generated' },
    );
    expect(aiNoModel.statusCode).toBe(400);
    const noFile = await app.inject({
      method: 'POST',
      url: '/media',
      ...form({ uploadedBy: 'ana' }),
    });
    expect(noFile.statusCode).toBe(400);
    const json = await app.inject({
      method: 'POST',
      url: '/media',
      payload: { uploadedBy: 'ana' },
    });
    expect(json.statusCode).toBe(400);
    const tooBig = await upload({
      name: 'big.png',
      type: 'image/png',
      data: Buffer.concat([await png(), Buffer.alloc(500_000)]),
    });
    expect(tooBig.statusCode).toBe(413);
  });

  it('serves files with their stored type, inline, never sniffed, with ranges', async () => {
    const { app, upload } = await setup();
    const created = await upload({
      name: 'pipe.jpeg',
      type: 'image/jpeg',
      data: await jpegWithExif(),
    });
    const { id } = created.json().item as MediaItem;

    const file = await app.inject({ method: 'GET', url: `/media/${id}/file` });
    expect(file.statusCode).toBe(200);
    expect(file.headers).toMatchObject({
      'content-type': 'image/jpeg',
      'x-content-type-options': 'nosniff',
      'content-disposition': `inline; filename="${id}.jpg"`,
      'accept-ranges': 'bytes',
      'content-length': String(file.rawPayload.length),
    });
    expect(file.headers['content-security-policy']).toContain('sandbox');
    // What is served has no EXIF: no camera, no position.
    expect((await sharp(file.rawPayload).metadata()).exif).toBeUndefined();
    expect(file.rawPayload.includes(Buffer.from(MAKE))).toBe(false);

    const part = await app.inject({
      method: 'GET',
      url: `/media/${id}/file`,
      headers: { range: 'bytes=0-9' },
    });
    expect(part.statusCode).toBe(206);
    expect(part.headers['content-range']).toBe(`bytes 0-9/${file.rawPayload.length}`);
    expect(part.rawPayload).toEqual(file.rawPayload.subarray(0, 10));
    const bad = await app.inject({
      method: 'GET',
      url: `/media/${id}/file`,
      headers: { range: 'bytes=999999-' },
    });
    expect(bad.statusCode).toBe(416);

    const thumb = await app.inject({ method: 'GET', url: `/media/${id}/thumb` });
    expect(thumb.statusCode).toBe(200);
    expect(thumb.headers['content-type']).toBe('image/webp');
    expect(thumb.headers['x-content-type-options']).toBe('nosniff');

    // Only library ids reach the store: no paths, no listing.
    for (const url of [
      '/media/..%2F..%2Fetc%2Fpasswd/file',
      '/media/not-a-uuid/file',
      `/media/${id}/../../file`,
    ]) {
      const response = await app.inject({ method: 'GET', url });
      expect([400, 404], url).toContain(response.statusCode);
    }
    const missing = await app.inject({ method: 'GET', url: `/media/${randomUUID()}/file` });
    expect(missing.statusCode).toBe(404);
  });

  it('stores videos without their metadata; they have no thumbnail', async () => {
    const { app, upload } = await setup();
    const created = await upload({ name: 'clip.mp4', type: 'video/mp4', data: mp4() });
    expect(created.statusCode).toBe(201);
    const item = created.json().item as MediaItem;
    expect(item).toMatchObject({
      kind: 'video',
      mime: 'video/mp4',
      durationSeconds: 2.5,
      hasThumbnail: false,
    });
    const thumb = await app.inject({ method: 'GET', url: `/media/${item.id}/thumb` });
    expect(thumb.statusCode).toBe(404);
    const file = await app.inject({ method: 'GET', url: `/media/${item.id}/file` });
    expect(file.headers['content-type']).toBe('video/mp4');
    expect(file.rawPayload.includes(Buffer.from('udta'))).toBe(false);
  });

  it('records consent, edits tags, deletes softly, and swaps a draft’s photo', async () => {
    const { db, brandId, app, upload, setModel } = await setup();
    const created = await upload(
      { name: 'team.png', type: 'image/png', data: await png(30, 30, '#884422') },
      { tags: 'team, van', peopleVisible: 'true', alt: 'The team by the van' },
    );
    const item = created.json().item as MediaItem;
    expect(item).toMatchObject({ peopleVisible: true, consent: null, usable: false });

    // A draft asks for a library photo of the van; the item cannot be used yet.
    const { signal } = await insertSignal(db, {
      brandId,
      source: 'manual',
      summary: 'New van',
      observedAt: '2026-01-07T10:00:00Z',
    });
    const topic = await proposeTopic(db, {
      brandId,
      weekStart: '2026-01-12',
      title: 'Meet the new van',
      format: 'image',
      audience: 'homeowners',
      signalIds: [signal.id],
      payload: { angle: 'Our van.', platforms: ['instagram'], whyNow: 'New van.' },
    });
    await decideTopic(db, { topicId: topic.id, decision: 'approved', decidedBy: 'ana' });
    setModel(
      stubModel(
        toolCallResult(
          {
            text: 'Say hello to our new van.',
            hashtags: [],
            media_plan: {
              template_id: 'single-headline',
              slots: [{ slot: 'image', source: 'library', query: 'team van', alt: 'Our van' }],
            },
          },
          'write_post',
        ),
      ).model,
    );
    const drafted = await app.inject({ method: 'POST', url: `/topics/${topic.id}/draft` });
    expect(drafted.json().run.status).toBe('succeeded');
    const [post] = await listPostsForTopics(db, [topic.id]);
    const postId = need(post).id;
    expect(post?.versions[0]?.checks.map((c) => c.code)).toContain('no_library_match');

    const swapRefused = await app.inject({
      method: 'POST',
      url: `/posts/${postId}/media`,
      payload: { slotIndex: 0, mediaId: item.id, requestedBy: 'bo' },
    });
    expect(swapRefused.statusCode).toBe(400);

    const patched = await app.inject({
      method: 'PATCH',
      url: `/media/${item.id}`,
      payload: {
        consent: { recordedBy: 'ana@example.com', scope: 'social posts' },
        tags: ['Team', 'Van', 'Winter'],
      },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({
      item: {
        usable: true,
        tags: ['team', 'van', 'winter'],
        consent: { recordedBy: 'ana@example.com' },
      },
      postsSentBackToDraft: [],
    });
    const unknownField = await app.inject({
      method: 'PATCH',
      url: `/media/${item.id}`,
      payload: { source: 'ai_generated' },
    });
    expect(unknownField.statusCode).toBe(400);

    const swapped = await app.inject({
      method: 'POST',
      url: `/posts/${postId}/media`,
      payload: { slotIndex: 0, mediaId: item.id, requestedBy: 'bo@example.com' },
    });
    expect(swapped.statusCode).toBe(200);
    const slot = swapped.json().post.versions.at(-1).content.mediaPlan.slots[0];
    expect(slot).toMatchObject({ resolved: { mediaId: item.id, chosenBy: 'bo@example.com' } });

    const deleted = await app.inject({ method: 'DELETE', url: `/media/${item.id}` });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json().item.deletedAt).not.toBeNull();
    expect((await app.inject({ method: 'GET', url: `/media/${item.id}/file` })).statusCode).toBe(
      404,
    );
    expect((await app.inject({ method: 'GET', url: '/media' })).json().total).toBe(0);
  });
});

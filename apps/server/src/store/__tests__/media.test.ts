import { sql } from 'kysely';
import { expect, it } from 'vitest';
import { describeWithDb, markRendered, useTestDatabase } from '../../__tests__/helpers/db.js';
import { contentWith, fakeSha, libraryItem } from '../../media/__tests__/fixtures.js';
import {
  addVersion,
  approveVersion,
  createPost,
  getPost,
  listMedia,
  queryStems,
  rejectVersion,
  schedulePost,
  scoreItem,
  searchLibrary,
  softDeleteMediaItem,
  updateMediaItem,
} from '../index.js';
import { approvedTopic, brand } from './fixtures.js';

const getDb = useTestDatabase();
const NOW = new Date('2026-01-08T09:00:00Z');

const draftPost = async (
  topicId: string,
  content = contentWith(),
  platform = 'instagram' as const,
) => createPost(getDb(), { topicId, platform, content, createdBy: 'drafter' });

const approve = async (postId: string) => {
  const post = await getPost(getDb(), postId);
  const latest = post?.versions.at(-1);
  if (!latest) throw new Error('no version');
  if (latest.templateId ?? latest.content.mediaPlan?.templateId)
    await markRendered(getDb(), latest.id);
  return approveVersion(getDb(), { postVersionId: latest.id, approver: 'ana@example.com' });
};

const usages = async (postId: string) =>
  getDb().selectFrom('media_usages').selectAll().where('post_id', '=', postId).execute();

describeWithDb('media library store', () => {
  it('stores the same file once per brand, and again after it was deleted', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const { id: otherBrand } = await brand(db);
    const sha256 = fakeSha();
    const first = await libraryItem(db, brandId, { sha256, tags: ['Frozen  Pipe', 'frozen pipe'] });
    expect(first.tags).toEqual(['frozen pipe']);
    const { insertMediaItem } = await import('../index.js');
    const again = await insertMediaItem(db, {
      ...{ brandId, sha256 },
      kind: 'image',
      mime: 'image/jpeg',
      sizeBytes: 1,
      width: 1,
      height: 1,
      durationSeconds: null,
      storageKey: 'x',
      thumbKey: null,
      tags: [],
      description: null,
      alt: null,
      source: 'own',
      aiProvider: null,
      aiModel: null,
      peopleVisible: false,
      consent: null,
      uploadedBy: 'bo',
    });
    expect(again).toEqual({ item: first, duplicate: true });
    // Another brand has its own library.
    expect((await libraryItem(db, otherBrand, { sha256 })).id).not.toBe(first.id);
    await softDeleteMediaItem(db, first.id);
    expect((await libraryItem(db, brandId, { sha256 })).id).not.toBe(first.id);
  });

  it('the database refuses provenance and consent that do not add up', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const item = await libraryItem(db, brandId);
    const set = (values: Record<string, unknown>) =>
      sql`update media_items set ${sql.join(
        Object.entries(values).map(([k, v]) => sql`${sql.id(k)} = ${v}`),
      )} where id = ${item.id}`.execute(db);
    await expect(set({ source: 'ai_generated' })).rejects.toMatchObject({ code: '23514' });
    await expect(set({ ai_provider: 'google', ai_model: 'imagen' })).rejects.toMatchObject({
      code: '23514',
    });
    await expect(
      set({ consent_recorded_by: 'ana', consent_recorded_at: NOW.toISOString() }),
    ).rejects.toMatchObject({ code: '23514' }); // consent without people visible
    await expect(set({ consent_recorded_by: 'ana' })).rejects.toMatchObject({ code: '23514' });
    const ai = await libraryItem(db, brandId, {
      source: 'ai_generated',
      aiProvider: 'google',
      aiModel: 'imagen-4',
    });
    expect(ai).toMatchObject({ source: 'ai_generated', aiProvider: 'google', usable: true });
  });

  it('refuses, in code and in the database, a post using people without consent', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const topic = await approvedTopic(db, brandId);
    const people = await libraryItem(db, brandId, { peopleVisible: true });
    expect(people.usable).toBe(false);

    // The database refuses the version outright, whatever code writes it.
    await expect(draftPost(topic.id, contentWith(people.id))).rejects.toMatchObject({
      code: '23514',
      message: expect.stringMatching(/shows people and no consent/),
    });
    // Another brand's item is refused too.
    const { id: otherBrand } = await brand(db);
    const foreign = await libraryItem(db, otherBrand);
    await expect(draftPost(topic.id, contentWith(foreign.id))).rejects.toMatchObject({
      message: expect.stringMatching(/another brand/),
    });

    const { item, postsSentBackToDraft } = await updateMediaItem(
      db,
      people.id,
      { consent: { recordedBy: 'ana@example.com', scope: 'social posts 2026' } },
      NOW,
    );
    expect(item).toMatchObject({
      usable: true,
      consent: {
        recordedBy: 'ana@example.com',
        recordedAt: NOW.toISOString(),
        scope: 'social posts 2026',
      },
    });
    expect(postsSentBackToDraft).toEqual([]);
    const post = await draftPost(topic.id, contentWith(people.id));
    expect(await usages(post.id)).toEqual([
      expect.objectContaining({ media_id: people.id, slot: 'image', slot_index: 0 }),
    ]);
    await approve(post.id);

    // Withdrawing consent sends the approved post back to draft…
    const withdrawn = await updateMediaItem(db, people.id, { consent: null }, NOW);
    expect(withdrawn.item.usable).toBe(false);
    expect(withdrawn.postsSentBackToDraft).toEqual([post.id]);
    expect((await getPost(db, post.id))?.status).toBe('draft');
    // …and it cannot be approved again: refused in code, with the check listed…
    await expect(approve(post.id)).rejects.toMatchObject({
      code: 'blocked',
      details: {
        blocking: [expect.objectContaining({ code: 'media_unusable', mediaId: people.id })],
      },
    });
    // …and by the database when the code is bypassed.
    await expect(
      db.updateTable('posts').set({ status: 'approved' }).where('id', '=', post.id).execute(),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('refuses to delete an item a scheduled or published post uses; soft-deletes otherwise', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const topic = await approvedTopic(db, brandId);
    const photo = await libraryItem(db, brandId, { tags: ['pipe'] });
    const post = await draftPost(topic.id, contentWith(photo.id));
    await approve(post.id);
    await schedulePost(db, { postId: post.id, scheduledAt: '2026-01-13T12:00:00Z' });

    await expect(softDeleteMediaItem(db, photo.id, NOW)).rejects.toMatchObject({
      code: 'conflict',
      message: expect.stringMatching(/scheduled or published/),
    });
    await expect(
      db.updateTable('media_items').set({ deleted_at: NOW }).where('id', '=', photo.id).execute(),
    ).rejects.toMatchObject({ code: '23001' });

    // A new version without the photo frees it.
    await addVersion(db, { postId: post.id, content: contentWith(), createdBy: 'ana' });
    const deleted = await softDeleteMediaItem(db, photo.id, NOW);
    expect(deleted).toMatchObject({ deletedAt: NOW.toISOString(), usable: false });
    expect((await listMedia(db, brandId)).items).toEqual([]);
    expect((await listMedia(db, brandId, { includeDeleted: true })).total).toBe(1);
  });

  it('keeps a used item from being removed, but a brand still deletes whole', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const topic = await approvedTopic(db, brandId);
    const photo = await libraryItem(db, brandId);
    await draftPost(topic.id, contentWith(photo.id));
    await expect(
      db.deleteFrom('media_items').where('id', '=', photo.id).execute(),
    ).rejects.toMatchObject({ code: '23503' });
    await db.deleteFrom('brands').where('id', '=', brandId).execute();
    expect(await db.selectFrom('media_items').select('id').execute()).toEqual([]);
  });

  it('edits tags and alt text; no people means no consent', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const item = await libraryItem(db, brandId, {
      peopleVisible: true,
      consent: { recordedBy: 'ana', scope: null },
    });
    const { item: edited } = await updateMediaItem(db, item.id, {
      tags: [' Van ', 'TEAM', 'van'],
      alt: 'Our van outside the workshop',
      peopleVisible: false,
    });
    expect(edited).toMatchObject({
      tags: ['van', 'team'],
      alt: 'Our van outside the workshop',
      peopleVisible: false,
      consent: null,
      usable: true,
    });
    await expect(
      updateMediaItem(db, item.id, { consent: { recordedBy: 'ana' } }),
    ).rejects.toMatchObject({ code: 'invalid' });
  });
});

describeWithDb('library search', () => {
  it('ranks tag matches above text matches and leaves out what cannot be used', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const best = await libraryItem(db, brandId, { tags: ['frozen pipe', 'winter'] });
    const half = await libraryItem(db, brandId, { tags: ['pipe', 'sink'] });
    const text = await libraryItem(db, brandId, { description: 'A copper pipe under the sink' });
    await libraryItem(db, brandId, { tags: ['van', 'team'] });
    await libraryItem(db, brandId, { tags: ['frozen pipe'], peopleVisible: true }); // no consent
    await libraryItem(db, brandId, { tags: ['frozen pipe'], kind: 'video', mime: 'video/mp4' });
    const deleted = await libraryItem(db, brandId, { tags: ['frozen pipe'] });
    await softDeleteMediaItem(db, deleted.id);

    const found = await searchLibrary(db, brandId, 'Frozen pipes', { kind: 'image', now: NOW });
    expect(found.map((c) => [c.item.id, c.score])).toEqual([
      [best.id, 1],
      [half.id, 0.5],
      [text.id, 0.3],
    ]);
    expect(await searchLibrary(db, brandId, 'the of', { now: NOW })).toEqual([]);
    // Videos come back when the kind is open.
    expect(await searchLibrary(db, brandId, 'frozen pipe', { now: NOW })).toHaveLength(4);
    expect(
      (
        await searchLibrary(db, brandId, 'frozen pipe', {
          kind: 'image',
          now: NOW,
          excludeIds: [best.id],
        })
      )[0]?.item.id,
    ).toBe(half.id);
  });

  it('leaves out items another topic used in the last weeks', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const photo = await libraryItem(db, brandId, { tags: ['frozen pipe'] });
    const usedBy = await approvedTopic(db, brandId);
    const drafting = await approvedTopic(db, brandId);
    const post = await draftPost(usedBy.id, contentWith(photo.id));
    const ids = async (options: Parameters<typeof searchLibrary>[3]) =>
      (await searchLibrary(db, brandId, 'frozen pipe', options)).map((c) => c.item.id);

    expect(await ids({ topicId: drafting.id })).toEqual([]);
    expect(await ids({ topicId: drafting.id, reuseDays: 0 })).toEqual([photo.id]);
    // The same topic's other platforms may use it.
    expect(await ids({ topicId: usedBy.id })).toEqual([photo.id]);
    // Long enough ago, it comes back.
    const later = new Date(Date.now() + 22 * 86_400_000);
    expect(await ids({ topicId: drafting.id, now: later })).toEqual([photo.id]);
    expect(await ids({ topicId: drafting.id, now: later, reuseDays: 30 })).toEqual([]);
    // A rejected post does not count.
    const latest = (await getPost(db, post.id))?.versions.at(-1);
    await rejectVersion(db, { postVersionId: latest?.id ?? '', approver: 'ana' });
    expect(await ids({ topicId: drafting.id })).toEqual([photo.id]);
  });

  it('scores the same way every time', () => {
    const stems = queryStems('The frozen PIPES, under a sink!');
    expect(stems).toEqual(['frozen', 'pipe', 'under', 'sink']);
    const item = { tags: ['pipe'], description: 'frozen water', alt: null };
    expect(scoreItem(stems, item)).toEqual({ score: 0.4, tagHits: 1, textHits: 1 });
    expect(scoreItem([], item).score).toBe(0);
  });
});

describeWithDb('media list', () => {
  it('filters by words, tag, kind and usability, with a total for paging', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    for (let i = 0; i < 5; i++) await libraryItem(db, brandId, { tags: ['pipe'] });
    await libraryItem(db, brandId, { tags: ['van'], description: 'Our van in winter' });
    await libraryItem(db, brandId, { tags: ['team'], peopleVisible: true });
    expect((await listMedia(db, brandId)).total).toBe(7);
    const page = await listMedia(db, brandId, { tag: 'pipe', limit: 2, offset: 2 });
    expect([page.items.length, page.total]).toEqual([2, 5]);
    expect((await listMedia(db, brandId, { q: 'winters' })).items[0]?.tags).toEqual(['van']);
    expect((await listMedia(db, brandId, { usable: false })).items[0]?.tags).toEqual(['team']);
    expect((await listMedia(db, brandId, { kind: 'video' })).total).toBe(0);
  });
});

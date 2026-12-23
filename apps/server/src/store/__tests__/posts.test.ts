import { expect, it } from 'vitest';
import type { PostDetail } from '@social-autopilot/core';
import { describeWithDb, useTestDatabase } from '../../__tests__/helpers/db.js';
import {
  addVersion,
  approveVersion,
  createPost,
  decideTopic,
  getPost,
  getTopic,
  proposeTopic,
  rejectVersion,
  schedulePost,
} from '../index.js';
import { WEEK, approvedTopic, brand } from './fixtures.js';

const getDb = useTestDatabase();

const firstVersion = (post: PostDetail) => {
  const version = post.versions[0];
  if (!version) throw new Error('post has no version');
  return version;
};

const draft = (topicId: string) => ({
  topicId,
  platform: 'instagram' as const,
  content: { text: 'Three signs a pipe is about to freeze', media: [] },
  templateId: 'tips-carousel',
  createdBy: 'drafter',
  instruction: 'first draft',
});

describeWithDb('posts', () => {
  it('drafts a post only from an approved topic', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const proposed = await proposeTopic(db, {
      brandId,
      weekStart: WEEK,
      title: 't',
      format: 'text',
    });
    await expect(createPost(db, draft(proposed.id))).rejects.toMatchObject({
      code: 'not_approved',
    });

    await decideTopic(db, { topicId: proposed.id, decision: 'rejected', decidedBy: 'ana' });
    await expect(createPost(db, draft(proposed.id))).rejects.toMatchObject({
      code: 'not_approved',
    });

    const topic = await approvedTopic(db, brandId);
    const post = await createPost(db, draft(topic.id));
    expect(post).toMatchObject({
      brandId,
      topicId: topic.id,
      platform: 'instagram',
      format: 'carousel', // from the topic
      status: 'draft',
      publishMode: 'manual',
      signalIds: topic.signalIds,
    });
    expect(post.versions).toHaveLength(1);
    expect(post.versions[0]).toMatchObject({
      versionNumber: 1,
      templateId: 'tips-carousel',
      createdBy: 'drafter',
      instruction: 'first draft',
      approvals: [],
    });
    expect((await getTopic(db, topic.id))?.status).toBe('drafted');

    // One topic, one post per platform.
    const second = await createPost(db, { ...draft(topic.id), platform: 'linkedin' });
    expect(second.platform).toBe('linkedin');
  });

  it('approves the latest version and schedules; a new version sends it back to draft', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const topic = await approvedTopic(db, brandId);
    const post = await createPost(db, draft(topic.id));
    const v1 = firstVersion(post);

    const approval = await approveVersion(db, {
      postVersionId: v1.id,
      approver: 'ana@example.com',
    });
    expect(approval).toMatchObject({ decision: 'approved', approver: 'ana@example.com' });
    expect((await getPost(db, post.id))?.status).toBe('approved');

    const scheduled = await schedulePost(db, {
      postId: post.id,
      scheduledAt: '2026-01-08T13:00:00Z',
    });
    expect(scheduled.status).toBe('scheduled');
    expect(scheduled.scheduledAt).toBe('2026-01-08T13:00:00.000Z');

    const v2 = await addVersion(db, {
      postId: post.id,
      content: { text: 'Shorter hook' },
      createdBy: 'ana@example.com',
      instruction: 'make the hook shorter',
    });
    expect(v2.versionNumber).toBe(2);
    expect((await getPost(db, post.id))?.status).toBe('draft');
    await expect(
      schedulePost(db, { postId: post.id, scheduledAt: '2026-01-08T13:00:00Z' }),
    ).rejects.toMatchObject({ code: 'not_approved' });
  });

  it('refuses to approve an old version, and the old approval does not approve the post', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const topic = await approvedTopic(db, brandId);
    const post = await createPost(db, draft(topic.id));
    const v1 = firstVersion(post);
    await addVersion(db, { postId: post.id, content: { text: 'v2' }, createdBy: 'drafter' });

    await expect(
      approveVersion(db, { postVersionId: v1.id, approver: 'ana@example.com' }),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect((await getPost(db, post.id))?.status).toBe('draft');

    // Even an approval row written straight to the table for v1 does not let the post through.
    await db
      .insertInto('approvals')
      .values({ post_id: post.id, post_version_id: v1.id, approver: 'ana', decision: 'approved' })
      .execute();
    await expect(
      db.updateTable('posts').set({ status: 'approved' }).where('id', '=', post.id).execute(),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('requires an approver', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const post = await createPost(db, draft((await approvedTopic(db, brandId)).id));
    await expect(
      approveVersion(db, { postVersionId: firstVersion(post).id, approver: '' }),
    ).rejects.toThrow();
    await expect(
      db
        .insertInto('approvals')
        .values({
          post_id: post.id,
          post_version_id: firstVersion(post).id,
          approver: '   ',
          decision: 'approved',
        })
        .execute(),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('refuses to schedule without approval, in code and in the database', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const post = await createPost(db, draft((await approvedTopic(db, brandId)).id));

    await expect(
      schedulePost(db, { postId: post.id, scheduledAt: '2026-01-08T13:00:00Z' }),
    ).rejects.toMatchObject({ code: 'not_approved' });

    // The trigger is the backstop for any write that skips the code.
    await expect(
      db
        .updateTable('posts')
        .set({ status: 'scheduled', scheduled_at: '2026-01-08T13:00:00Z' })
        .where('id', '=', post.id)
        .execute(),
    ).rejects.toMatchObject({ code: '23514' });
    expect((await getPost(db, post.id))?.status).toBe('draft');
  });

  it('rejects a version; a new version reopens the post as a draft', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const post = await createPost(db, draft((await approvedTopic(db, brandId)).id));
    const rejection = await rejectVersion(db, {
      postVersionId: firstVersion(post).id,
      approver: 'ana@example.com',
      note: 'Claims a price we cannot back',
    });
    expect(rejection).toMatchObject({
      decision: 'rejected',
      note: 'Claims a price we cannot back',
    });
    expect((await getPost(db, post.id))?.status).toBe('rejected');
    await expect(
      approveVersion(db, { postVersionId: firstVersion(post).id, approver: 'ana' }),
    ).rejects.toMatchObject({ code: 'conflict' });

    await addVersion(db, { postId: post.id, content: { text: 'No price' }, createdBy: 'drafter' });
    expect((await getPost(db, post.id))?.status).toBe('draft');
  });

  it('keeps the full history: versions, who approved or rejected each, and the signals', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const topic = await approvedTopic(db, brandId);
    const post = await createPost(db, draft(topic.id));
    await rejectVersion(db, { postVersionId: firstVersion(post).id, approver: 'bo@example.com' });
    const v2 = await addVersion(db, {
      postId: post.id,
      content: { text: 'v2' },
      createdBy: 'drafter',
    });
    await approveVersion(db, { postVersionId: v2.id, approver: 'ana@example.com' });

    const detail = await getPost(db, post.id);
    expect(detail?.status).toBe('approved');
    expect(detail?.signalIds).toEqual(topic.signalIds);
    expect(
      detail?.versions.map((v) => [
        v.versionNumber,
        v.approvals.map((a) => [a.decision, a.approver]),
      ]),
    ).toEqual([
      [1, [['rejected', 'bo@example.com']]],
      [2, [['approved', 'ana@example.com']]],
    ]);

    // History is immutable.
    await expect(
      db
        .updateTable('post_versions')
        .set({ created_by: 'someone else' })
        .where('id', '=', v2.id)
        .execute(),
    ).rejects.toMatchObject({ code: '23001' });
  });

  it('returns null for an unknown post', async () => {
    expect(await getPost(getDb(), '00000000-0000-4000-8000-000000000000')).toBeNull();
  });
});

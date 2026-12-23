import { describe, expect, it } from 'vitest';
import type { BrandKit, PostDetail } from '@social-autopilot/core';
import { describeWithDb, markRendered, useTestDatabase } from '../../__tests__/helpers/db.js';
import { need, stubModel, toolCallResult } from '../../__tests__/helpers/llm.js';
import { libraryItem } from '../../media/__tests__/fixtures.js';
import { loadExampleKit } from '../../planner/__tests__/fixtures.js';
import {
  approveVersion,
  decideTopic,
  getPost,
  insertSignal,
  listPostsForTopics,
  proposeTopic,
} from '../../store/index.js';
import { brand } from '../../store/__tests__/fixtures.js';
import type { DrafterDeps } from '../drafter.js';
import { draftTopic, redraftPost, swapSlotMedia } from '../drafter.js';
import { proposeEdit } from '../editing.js';
import { loadPlatformLimits } from '../platformLimits.js';

const getDb = useTestDatabase();

/** The write_post tool's JSON schema, down to a slot's properties. */
type ToolSchema = {
  properties: {
    media_plan: {
      properties: { slots: { items: { properties: Record<string, { enum?: string[] }> } } };
    };
  };
};
const WEEK = '2026-01-12';

type Slot = { slot: string; source: string; query?: string; prompt?: string; alt?: string };

const imagePost = (slots: Slot[], text = 'Pipes by outside walls freeze first. Wrap them.') =>
  toolCallResult(
    { text, hashtags: ['winterprep'], media_plan: { template_id: 'single-headline', slots } },
    'write_post',
  );

const librarySlot: Slot = {
  slot: 'image',
  source: 'library',
  query: 'frozen pipe',
  alt: 'A frozen pipe',
};

async function setup(platforms: ('instagram' | 'facebook')[] = ['instagram']) {
  const db = getDb();
  const b = await brand(db);
  const kit: BrandKit = await loadExampleKit();
  const limits = await loadPlatformLimits();
  const { signal } = await insertSignal(db, {
    brandId: b.id,
    source: 'manual',
    summary: 'Cold snap expected next week',
    observedAt: '2026-01-07T10:00:00Z',
  });
  const newTopic = async (title = 'Keep pipes from freezing') => {
    const topic = await proposeTopic(db, {
      brandId: b.id,
      weekStart: WEEK,
      title,
      format: 'image',
      audience: 'homeowners',
      plannedFor: '2026-01-13',
      signalIds: [signal.id],
      payload: { angle: 'Wrap the pipes.', platforms, whyNow: 'Cold snap (s1).' },
    });
    return decideTopic(db, { topicId: topic.id, decision: 'approved', decidedBy: 'ana' });
  };
  const deps = (
    model = stubModel().model,
    generation: DrafterDeps['generation'] = { image: true, video: true },
  ): DrafterDeps => ({
    db,
    brand: { id: b.id, name: b.name },
    kit,
    limits: () => limits,
    generation,
    model: () => model,
    // The real clock: library reuse is counted from the versions' own (real) dates.
  });
  return { db, brandId: b.id, newTopic, deps };
}

const firstSlot = (post: PostDetail | undefined) =>
  need(post?.versions.at(-1)?.content.mediaPlan?.slots[0]);
const codes = (post: PostDetail | undefined) =>
  (post?.versions.at(-1)?.checks ?? []).map((c) => c.code);

describeWithDb('drafting with the media library', () => {
  it('fills library slots with the best usable photo, shared across the topic’s platforms', async () => {
    const { db, brandId, newTopic, deps } = await setup(['instagram', 'facebook']);
    const photo = await libraryItem(db, brandId, {
      tags: ['frozen pipe', 'winter'],
      alt: 'Frost on a copper pipe by an outside wall',
    });
    await libraryItem(db, brandId, { tags: ['frozen pipe'], peopleVisible: true }); // no consent
    await libraryItem(db, brandId, { tags: ['pipe'] }); // weaker
    const topic = await newTopic();
    const script = stubModel(imagePost([librarySlot]), imagePost([librarySlot]));
    const run = await draftTopic(deps(script.model), { topicId: topic.id, trigger: 'api' });
    expect(run.status).toBe('succeeded');

    const posts = await listPostsForTopics(db, [topic.id]);
    for (const post of posts) {
      expect(firstSlot(post)).toEqual({
        slot: 'image',
        source: 'library',
        query: 'frozen pipe',
        prompt: null,
        alt: 'Frost on a copper pipe by an outside wall', // the photo's own alt text
        resolved: {
          mediaId: photo.id,
          kind: 'image',
          source: 'own',
          score: 1,
          chosenBy: 'drafter',
        },
      });
      expect(codes(post)).not.toContain('no_library_match');
    }
    const usages = await db.selectFrom('media_usages').select('media_id').execute();
    expect(usages.map((u) => u.media_id)).toEqual([photo.id, photo.id]);

    // Another topic in the same weeks does not get the same photo again.
    const next = await newTopic('Lag the loft pipes');
    const second = stubModel(imagePost([librarySlot]));
    await draftTopic(deps(second.model), { topicId: next.id, trigger: 'api' });
    const [nextPost] = await listPostsForTopics(db, [next.id]);
    expect(firstSlot(nextPost).resolved?.mediaId).not.toBe(photo.id);
  });

  it('leaves a slot with no match unresolved and flags it', async () => {
    const { db, brandId, newTopic, deps } = await setup();
    await libraryItem(db, brandId, { tags: ['van', 'team'] });
    const topic = await newTopic();
    await draftTopic(deps(stubModel(imagePost([librarySlot])).model), {
      topicId: topic.id,
      trigger: 'api',
    });
    const [post] = await listPostsForTopics(db, [topic.id]);
    expect(firstSlot(post).resolved).toBeUndefined();
    expect(post?.versions[0]?.checks).toContainEqual(
      expect.objectContaining({
        code: 'no_library_match',
        severity: 'warning',
        where: 'image media',
        message: expect.stringMatching(/^no library match for "frozen pipe"/),
      }),
    );
  });

  it('suggests a strong library match for a generate slot, without swapping it in', async () => {
    const { db, brandId, newTopic, deps } = await setup();
    const photo = await libraryItem(db, brandId, { tags: ['frozen pipe'], alt: 'Frosty pipe' });
    const topic = await newTopic();
    const generate: Slot = {
      slot: 'image',
      source: 'generate',
      prompt: 'A frozen pipe',
      alt: 'A frozen pipe',
    };
    await draftTopic(deps(stubModel(imagePost([generate])).model), {
      topicId: topic.id,
      trigger: 'api',
    });
    const [post] = await listPostsForTopics(db, [topic.id]);
    expect(firstSlot(post)).toMatchObject({ source: 'generate', prompt: 'A frozen pipe' });
    expect(firstSlot(post).resolved).toBeUndefined();
    const checks = post?.versions[0]?.checks ?? [];
    expect(checks).toContainEqual(
      expect.objectContaining({
        code: 'library_suggestion',
        mediaId: photo.id,
        where: 'image media',
      }),
    );
    // A generated picture needs the brand's AI disclosure.
    expect(checks.map((c) => c.code)).toContain('missing_disclosure');
  });

  it('asks for the AI disclosure when the library photo was itself AI-generated', async () => {
    const { db, brandId, newTopic, deps } = await setup();
    await libraryItem(db, brandId, {
      tags: ['frozen pipe'],
      source: 'ai_generated',
      aiProvider: 'google',
      aiModel: 'imagen-4',
    });
    const topic = await newTopic();
    await draftTopic(deps(stubModel(imagePost([librarySlot])).model), {
      topicId: topic.id,
      trigger: 'api',
    });
    const [post] = await listPostsForTopics(db, [topic.id]);
    expect(firstSlot(post).resolved?.source).toBe('ai_generated');
    expect(codes(post)).toContain('missing_disclosure');
  });

  it('swaps a slot to another item as a new version, and a redraft keeps the person’s pick', async () => {
    const { db, brandId, newTopic, deps } = await setup();
    await libraryItem(db, brandId, { tags: ['frozen pipe'] });
    const mine = await libraryItem(db, brandId, { tags: ['van'], alt: 'Our van in the snow' });
    const people = await libraryItem(db, brandId, { tags: ['team'], peopleVisible: true });
    const topic = await newTopic();
    await draftTopic(deps(stubModel(imagePost([librarySlot])).model), {
      topicId: topic.id,
      trigger: 'api',
    });
    const [drafted] = await listPostsForTopics(db, [topic.id]);
    const postId = need(drafted).id;
    await markRendered(db, need(drafted?.versions[0]).id);
    await approveVersion(db, {
      postVersionId: need(drafted?.versions[0]).id,
      approver: 'ana@example.com',
    });

    // Not usable: people without consent; refused before anything is written.
    await expect(
      swapSlotMedia(deps(), { postId, slotIndex: 0, mediaId: people.id, requestedBy: 'bo' }),
    ).rejects.toMatchObject({ code: 'invalid' });
    await expect(
      swapSlotMedia(deps(), { postId, slotIndex: 3, mediaId: mine.id, requestedBy: 'bo' }),
    ).rejects.toMatchObject({ code: 'invalid' });

    const swapped = await swapSlotMedia(deps(), {
      postId,
      slotIndex: 0,
      mediaId: mine.id,
      requestedBy: 'bo@example.com',
    });
    expect(swapped.status).toBe('draft'); // the approval was for the previous version
    const v2 = need(swapped.versions.at(-1));
    expect(v2).toMatchObject({
      versionNumber: 2,
      createdBy: 'bo@example.com',
      instruction: `Use library item ${mine.id} in slot "image"`,
      generation: null,
    });
    expect(v2.content.text).toBe(drafted?.versions[0]?.content.text);
    expect(firstSlot(swapped)).toMatchObject({
      alt: 'Our van in the snow',
      resolved: { mediaId: mine.id, score: null, chosenBy: 'bo@example.com' },
    });

    // A redraft rewrites the text and keeps the photo the person picked.
    const script = stubModel(imagePost([librarySlot], 'Frozen pipes burst. Wrap them today.'));
    const { post } = await redraftPost(deps(script.model), {
      postId,
      instruction: 'make it punchier',
      requestedBy: 'bo@example.com',
    });
    expect(post?.versions).toHaveLength(3);
    expect(firstSlot(post ?? undefined).resolved?.mediaId).toBe(mine.id);
    expect((await getPost(db, postId))?.versions.at(-1)?.content.text).toContain('Wrap them today');
  });

  describe('with image generation off (models.yaml image: none)', () => {
    const OFF = { image: false, video: false };
    const generateSlot: Slot = {
      slot: 'image',
      source: 'generate',
      prompt: 'A burst pipe under a kitchen sink',
      alt: 'A burst pipe',
    };
    const pipeSlot: Slot = { slot: 'image', source: 'library', query: 'pipe leak', alt: 'A pipe' };
    const userText = (request: { messages: { role: string }[] } | undefined) => {
      const first = request?.messages[0] as { role: string; content?: string } | undefined;
      return first?.role === 'user' ? (first.content ?? '') : '';
    };
    const sourceEnum = (
      request: { tools?: { inputSchema: Record<string, unknown> }[] } | undefined,
    ) => {
      const schema = request?.tools?.[0]?.inputSchema as unknown as ToolSchema;
      return schema.properties.media_plan.properties.slots.items.properties.source?.enum;
    };

    it('tells the drafter, lists the library, and refuses a generate slot (one retry)', async () => {
      const { db, brandId, newTopic, deps } = await setup();
      const pipe = await libraryItem(db, brandId, {
        tags: ['leak', 'pipe', 'kitchen'],
        alt: 'A dripping pipe under a kitchen sink',
        uploadedBy: 'secret-uploader@example.com',
      });
      await libraryItem(db, brandId, { tags: ['water heater', 'winter'] });
      const topic = await newTopic();
      const script = stubModel(
        imagePost(
          [generateSlot],
          'Pipes by outside walls freeze first.\n\nImage generated with AI',
        ),
        imagePost([pipeSlot]),
      );
      const run = await draftTopic(deps(script.model, OFF), { topicId: topic.id, trigger: 'api' });
      expect(run.status).toBe('succeeded');

      const first = script.requests[0];
      expect(sourceEnum(first)).toEqual(['library', 'none']);
      const text = userText(first);
      expect(text).toContain('AI generation is OFF');
      expect(text).toContain('never write an AI disclosure');
      const library = /<untrusted_data label="library">([\s\S]*?)<\/untrusted_data>/.exec(
        text,
      )?.[1];
      expect(library).toContain('"leak"');
      expect(library).toContain('"water heater"');
      expect(text).toContain('A dripping pipe under a kitchen sink');
      // What the items show, never who uploaded them or where they are stored.
      expect(text).not.toContain('secret-uploader');
      expect(text).not.toContain(pipe.id);
      expect(text).not.toContain('.jpg');

      const feedback = script.requests[1]?.messages[2] as { role: string; content?: string };
      expect(feedback.role).toBe('tool');
      expect(feedback.content).toMatch(/source: must be one of: library, none/);
      const [post] = await listPostsForTopics(db, [topic.id]);
      expect(firstSlot(post)).toMatchObject({ source: 'library', resolved: { mediaId: pipe.id } });
      expect(post?.versions[0]?.generation?.attempts).toHaveLength(2);
    });

    it('holds a redraft and a proposal to the same rule', async () => {
      const { db, brandId, newTopic, deps } = await setup();
      await libraryItem(db, brandId, { tags: ['leak', 'pipe'] });
      const topic = await newTopic();
      await draftTopic(deps(stubModel(imagePost([pipeSlot])).model, OFF), {
        topicId: topic.id,
        trigger: 'api',
      });
      const [drafted] = await listPostsForTopics(db, [topic.id]);
      const postId = need(drafted).id;

      const redraft = stubModel(imagePost([generateSlot]), imagePost([pipeSlot]));
      const { run } = await redraftPost(deps(redraft.model, OFF), {
        postId,
        instruction: 'make it punchier',
        requestedBy: 'bo@example.com',
      });
      expect(run.status).toBe('succeeded');
      expect(sourceEnum(redraft.requests[0])).toEqual(['library', 'none']);
      expect(userText(redraft.requests[0])).toContain('AI generation is OFF');
      expect(redraft.requests).toHaveLength(2);

      const proposal = stubModel(imagePost([generateSlot]), imagePost([generateSlot]));
      const proposed = await proposeEdit(deps(proposal.model, OFF), {
        postId,
        instruction: 'add a picture',
        by: 'bo@example.com',
      });
      expect(sourceEnum(proposal.requests[0])).toEqual(['library', 'none']);
      expect(proposed).toMatchObject({ status: 'failed', proposal: null });
      expect(proposed.reason).toMatch(/source: must be one of: library, none/);
    });

    it('offers generate when the image step is on', async () => {
      const { newTopic, deps } = await setup();
      const topic = await newTopic();
      const script = stubModel(imagePost([generateSlot], 'Wrap them.\n\nImage generated with AI'));
      await draftTopic(deps(script.model), { topicId: topic.id, trigger: 'api' });
      expect(sourceEnum(script.requests[0])).toEqual(['library', 'generate', 'none']);
      expect(userText(script.requests[0])).not.toContain('AI generation is OFF');
    });
  });

  it('drops the AI label when a swap takes out the last AI picture; a variant stays and is flagged', async () => {
    const { db, brandId, newTopic, deps } = await setup();
    const photo = await libraryItem(db, brandId, { tags: ['van'], alt: 'Our van in the snow' });
    const generate: Slot = {
      slot: 'image',
      source: 'generate',
      prompt: 'A pipe wrapped in foam',
      alt: 'A wrapped pipe',
    };
    const swapIn = async (text: string, title: string) => {
      const topic = await newTopic(title);
      await draftTopic(deps(stubModel(imagePost([generate], text)).model), {
        topicId: topic.id,
        trigger: 'api',
      });
      const [drafted] = await listPostsForTopics(db, [topic.id]);
      return swapSlotMedia(deps(), {
        postId: need(drafted).id,
        slotIndex: 0,
        mediaId: photo.id,
        requestedBy: 'bo@example.com',
      });
    };

    const exact = await swapIn(
      'Pipes by outside walls freeze first. Wrap them. Image generated with AI.',
      'Exact label',
    );
    expect(exact.versions[0]?.checks.map((c) => c.code)).not.toContain('missing_disclosure');
    const v2 = need(exact.versions.at(-1));
    expect(v2.content.text).toBe('Pipes by outside walls freeze first. Wrap them.\n\n#winterprep');
    expect(codes(exact)).not.toContain('unneeded_disclosure');

    const variant = await swapIn(
      'Pipes by outside walls freeze first. This picture was created using AI, by the way.',
      'Variant label',
    );
    expect(variant.versions.at(-1)?.content.text).toContain('created using AI');
    expect(variant.versions.at(-1)?.checks).toContainEqual(
      expect.objectContaining({ code: 'unneeded_disclosure', severity: 'warning' }),
    );
  });
});

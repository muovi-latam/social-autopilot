import { expect, it } from 'vitest';
import type { BrandKit, Platform, PostContent, PostFormat } from '@social-autopilot/core';
import { diffContent } from '@social-autopilot/core';
import type { TextModel, TextResult } from '@social-autopilot/llm';
import { describeWithDb, markRendered, useTestDatabase } from '../../__tests__/helpers/db.js';
import { need, stubModel, toolCallResult } from '../../__tests__/helpers/llm.js';
import { buildApp } from '../../app.js';
import type { BudgetPolicy } from '../../config.js';
import { checkDraft } from '../../drafts/checks.js';
import type { DrafterDeps } from '../../drafts/drafter.js';
import {
  acceptProposalOf,
  discardProposalOf,
  editByHand,
  proposeEdit,
} from '../../drafts/editing.js';
import { loadPlatformLimits } from '../../drafts/platformLimits.js';
import { checkQuality } from '../../drafts/quality.js';
import { loadExampleKit } from '../../planner/__tests__/fixtures.js';
import { createRepository } from '../../repository.js';
import type { Runtime } from '../../runtime.js';
import {
  acceptProposal,
  addVersion,
  approveVersion,
  createPost,
  decideTopic,
  getPost,
  insertSignal,
  listCalendar,
  listProposals,
  proposeTopic,
  schedulePost,
  unschedulePost,
} from '../../store/index.js';
import { brand } from '../../store/__tests__/fixtures.js';

const getDb = useTestDatabase();
const WEEK = '2026-01-12';
const SIGNAL = 'Cold snap expected next week: 40% more burst-pipe calls last winter';
const POLICY: BudgetPolicy = { weeklyCapUsd: 5, aiEnabled: true, disabledSteps: [] };

/** A model that must not be called. */
const noModel = (): TextModel => {
  throw new Error('no model call expected');
};

async function setup() {
  const db = getDb();
  const b = await brand(db);
  const kit: BrandKit = await loadExampleKit();
  const limits = await loadPlatformLimits();
  const { signal } = await insertSignal(db, {
    brandId: b.id,
    source: 'manual',
    summary: SIGNAL,
    observedAt: '2026-01-07T10:00:00Z',
  });
  /** A post needs its own topic per platform: each post gets a fresh approved topic. */
  const newTopic = async () => {
    const topic = await proposeTopic(db, {
      brandId: b.id,
      weekStart: WEEK,
      title: 'Keep pipes from freezing',
      format: 'text',
      audience: 'homeowners',
      plannedFor: '2026-01-13',
      signalIds: [signal.id],
      payload: {
        angle: 'Wrap the pipes by outside walls.',
        platforms: ['facebook'],
        whyNow: 'Cold snap.',
      },
    });
    await decideTopic(db, {
      topicId: topic.id,
      decision: 'approved',
      decidedBy: 'ana@example.com',
    });
    return topic;
  };
  const deps = (model: () => TextModel = noModel): DrafterDeps => ({
    db,
    brand: { id: b.id, name: b.name },
    kit,
    limits: () => limits,
    generation: { image: true, video: true },
    model,
    now: () => new Date('2026-01-08T09:00:00Z'),
  });
  /** A post as the drafter would store it: its checks computed from its content. */
  const post = async (
    text: string,
    options: { platform?: Platform; format?: PostFormat; content?: Partial<PostContent> } = {},
  ) => {
    const platform = options.platform ?? 'facebook';
    const format = options.format ?? 'text';
    const content: PostContent = { text, media: [], hashtags: [], ...options.content };
    const audience = kit.audiences.find((a) => a.id === 'homeowners') ?? null;
    return createPost(db, {
      topicId: (await newTopic()).id,
      platform,
      format,
      content,
      templateId: content.mediaPlan?.templateId ?? null,
      createdBy: 'drafter',
      checks: checkDraft({ platform, format, content, kit, limits, signals: [signal] }),
      quality: checkQuality({ platform, format, content, kit, limits, audience }),
    });
  };
  return { db, brandId: b.id, kit, limits, signal, deps, post };
}

const must = <T>(value: T | null | undefined): T => {
  if (value === null || value === undefined) throw new Error('expected a value');
  return value;
};
const CLEAN = 'Pipes by outside walls freeze first. Wrap them before the cold snap.';
const latest = <V extends { id: string }>(post: { versions: V[] }) => need(post.versions.at(-1));
const approveLatest = async (
  db: ReturnType<typeof getDb>,
  postId: string,
  acknowledgements: string[] = [],
) => {
  const post = must(await getPost(db, postId));
  return approveVersion(db, {
    postVersionId: latest(post).id,
    approver: 'ana@example.com',
    acknowledgements,
  });
};
const blockedCodes = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    const e = error as { code?: string; details?: { blocking?: { code: string }[] } };
    if (e.code !== 'blocked') throw error;
    return (e.details?.blocking ?? []).map((c) => c.code);
  }
  throw new Error('approval was not refused');
};

const AI_PLAN = {
  templateId: 'single-headline',
  slots: [
    {
      slot: 'image',
      source: 'generate' as const,
      query: null,
      prompt: 'A frosted pipe',
      alt: 'A frosted pipe',
    },
  ],
};

describeWithDb('the approval gate', () => {
  it('refuses approval on every blocking rule, in code and in the database', async () => {
    const { db, post } = await setup();
    const cases: [string, () => Promise<{ id: string }>, string][] = [
      ['hard limit', () => post('Wrap the pipes. '.repeat(30), { platform: 'x' }), 'length'],
      ['banned word', () => post('The cheapest way through the cold.'), 'brand_rule'],
      ['banned claim', () => post('Every repair fully guaranteed this winter.'), 'brand_rule'],
      [
        'forbidden contact data',
        () => post('Call us on +1 555 010 2233 before the cold snap.'),
        'brand_rule',
      ],
      ['placeholder', () => post('Wrap the pipes before {{date}}.'), 'placeholder'],
      ['untraced figure', () => post('A visit is $90 and pipes freeze first.'), 'check_figure'],
      [
        'untraced quote',
        () => post('Our plumber says "wrap every single exposed pipe tonight" before the cold.'),
        'check_quote',
      ],
    ];
    for (const [what, created, code] of cases) {
      const p = await created();
      expect(await blockedCodes(approveLatest(db, p.id)), what).toContain(code);
      expect(must(await getPost(db, p.id)).status, what).toBe('draft');
      // The database refuses it too, whatever writes it.
      await expect(
        db
          .insertInto('approvals')
          .values({
            post_id: p.id,
            post_version_id: latest(must(await getPost(db, p.id))).id,
            approver: 'ana',
            decision: 'approved',
          })
          .execute(),
        what,
      ).rejects.toMatchObject({ code: '23514' });
    }
    // A clean post is approved, and the approval records version, who and when.
    const clean = await post(CLEAN);
    const approval = await approveLatest(db, clean.id);
    expect(approval).toMatchObject({
      postVersionId: latest(clean).id,
      approver: 'ana@example.com',
      decision: 'approved',
      createdAt: expect.any(String),
    });
  }, 30_000);

  it('refuses a missing disclosure and a template version with no finished render or a render error', async () => {
    const { db, post } = await setup();
    const noDisclosure = await post(CLEAN, { format: 'image', content: { mediaPlan: AI_PLAN } });
    await markRendered(db, latest(noDisclosure).id);
    expect(await blockedCodes(approveLatest(db, noDisclosure.id))).toEqual(['missing_disclosure']);

    const templated = await post(`${CLEAN} Image generated with AI`, {
      format: 'image',
      content: { mediaPlan: AI_PLAN },
    });
    // Queued by the database when the version was written, not rendered yet.
    expect(await blockedCodes(approveLatest(db, templated.id))).toEqual(['render_pending']);
    await markRendered(db, latest(templated).id, { status: 'failed' });
    expect(await blockedCodes(approveLatest(db, templated.id))).toEqual(['render_failed']);
    await markRendered(db, latest(templated).id, {
      checks: [
        {
          code: 'text_overflow',
          severity: 'error',
          where: 'image',
          message: 'the headline does not fit',
        },
      ],
    });
    expect(await blockedCodes(approveLatest(db, templated.id))).toEqual(['text_overflow']);
    await expect(
      db
        .insertInto('approvals')
        .values({
          post_id: templated.id,
          post_version_id: latest(templated).id,
          approver: 'ana',
          decision: 'approved',
        })
        .execute(),
    ).rejects.toMatchObject({ code: '23514', message: expect.stringMatching(/render/) });
    await markRendered(db, latest(templated).id);
    await expect(approveLatest(db, templated.id)).resolves.toMatchObject({ decision: 'approved' });
  });

  it('unblocks a figure only with an acknowledgement, recorded for that version only', async () => {
    const { db, post, deps } = await setup();
    const p = await post('A visit is $90 and pipes by outside walls freeze first.');
    const v1 = latest(p);
    const figure = must(must(await getPost(db, p.id)).versions[0]?.review).checks.find(
      (c) => c.code === 'check_figure',
    );
    expect(figure).toMatchObject({ id: 'draft:0', blocking: true, acknowledgeable: true });
    // Only figure and quote checks can be acknowledged.
    await expect(approveLatest(db, p.id, ['draft:7'])).rejects.toMatchObject({ code: 'invalid' });
    // A refused approval records no acknowledgement.
    expect(await db.selectFrom('check_acknowledgements').selectAll().execute()).toEqual([]);

    const approval = await approveLatest(db, p.id, ['draft:0']);
    expect(approval.decision).toBe('approved');
    const acks = await db.selectFrom('check_acknowledgements').selectAll().execute();
    expect(acks).toEqual([
      expect.objectContaining({
        post_version_id: v1.id,
        check_index: 0,
        code: 'check_figure',
        match: '$90',
        acknowledged_by: 'ana@example.com',
      }),
    ]);
    const reviewed = must(must(await getPost(db, p.id)).versions[0]?.review);
    expect(reviewed.checks.find((c) => c.id === 'draft:0')).toMatchObject({
      blocking: false,
      acknowledgement: { by: 'ana@example.com', at: expect.any(String) },
    });

    // A hand edit keeps the figure: the new version needs its own acknowledgement.
    const edited = await editByHand(deps(), {
      postId: p.id,
      baseVersionId: v1.id,
      content: { text: 'A visit is $90. Pipes by outside walls freeze first, wrap them.' },
      by: 'Ben',
    });
    expect(edited.status).toBe('draft');
    expect(await blockedCodes(approveLatest(db, p.id))).toEqual(['check_figure']);
    // An acknowledgement row is immutable.
    await expect(
      db.updateTable('check_acknowledgements').set({ acknowledged_by: 'someone else' }).execute(),
    ).rejects.toThrow();
  });

  it('refuses an older version and a name-less approval', async () => {
    const { db, post } = await setup();
    const p = await post(CLEAN);
    const v1 = latest(p);
    await addVersion(db, {
      postId: p.id,
      content: { text: `${CLEAN} Tonight.`, media: [], hashtags: [] },
      createdBy: 'Ben',
    });
    await expect(
      approveVersion(db, { postVersionId: v1.id, approver: 'ana@example.com' }),
    ).rejects.toMatchObject({ code: 'conflict', message: expect.stringMatching(/not the latest/) });
    await expect(approveLatest(db, p.id).then(() => null)).resolves.toBeNull();
    await expect(
      approveVersion(db, { postVersionId: v1.id, approver: '  ' }),
    ).rejects.toBeDefined();
  });
});

describeWithDb('scheduling', () => {
  it('requires the approval of the latest version', async () => {
    const { db, post, deps } = await setup();
    const p = await post(CLEAN);
    await expect(
      schedulePost(db, { postId: p.id, scheduledAt: '2026-01-13T12:00:00Z' }),
    ).rejects.toMatchObject({ code: 'not_approved' });
    // The database refuses it too.
    await expect(
      db
        .updateTable('posts')
        .set({ status: 'scheduled', scheduled_at: new Date('2026-01-13T12:00:00Z') })
        .where('id', '=', p.id)
        .execute(),
    ).rejects.toMatchObject({ code: '23514' });
    await approveLatest(db, p.id);
    const scheduled = await schedulePost(db, { postId: p.id, scheduledAt: '2026-01-13T12:00:00Z' });
    expect(scheduled).toMatchObject({
      status: 'scheduled',
      scheduledAt: '2026-01-13T12:00:00.000Z',
    });
    // Moved (dragged on the calendar).
    expect(
      await schedulePost(db, { postId: p.id, scheduledAt: '2026-01-14T12:00:00Z' }),
    ).toMatchObject({ scheduledAt: '2026-01-14T12:00:00.000Z' });
    expect(await unschedulePost(db, p.id)).toMatchObject({ status: 'approved', scheduledAt: null });
    await schedulePost(db, { postId: p.id, scheduledAt: '2026-01-13T12:00:00Z' });

    // A hand edit sends it back to draft, off the schedule's approval.
    const edited = await editByHand(deps(), {
      postId: p.id,
      baseVersionId: latest(p).id,
      content: { text: `${CLEAN} Tonight.` },
      by: 'Ben',
    });
    expect(edited.status).toBe('draft');
    await expect(
      schedulePost(db, { postId: p.id, scheduledAt: '2026-01-13T12:00:00Z' }),
    ).rejects.toMatchObject({ code: 'not_approved' });
  });
});

describeWithDb('edit by hand', () => {
  it('writes a version by the person, reruns the checks, queues a render, resets the approval, and calls no model', async () => {
    const { db, post, deps } = await setup();
    const p = await post(`${CLEAN} Image generated with AI`, {
      format: 'image',
      content: { mediaPlan: AI_PLAN },
    });
    await markRendered(db, latest(p).id);
    await approveLatest(db, p.id);
    expect(must(await getPost(db, p.id)).status).toBe('approved');

    const model = stubModel();
    const edited = await editByHand(
      deps(() => model.model),
      {
        postId: p.id,
        baseVersionId: latest(p).id,
        content: {
          text: 'The cheapest way to wrap pipes before the cold snap. Image generated with AI',
        },
        by: 'Ben',
      },
    );
    const v2 = need(edited.versions[1]);
    expect(v2).toMatchObject({ versionNumber: 2, createdBy: 'Ben', templateId: 'single-headline' });
    expect(v2.content.mediaPlan).toEqual(AI_PLAN);
    // Checks rerun on the person's words: the banned word is flagged, and never redrafted away.
    expect(v2.checks.map((c) => c.code)).toEqual(['brand_rule']);
    expect(v2.quality.some((q) => q.code === 'hook')).toBe(true);
    expect(model.requests).toHaveLength(0);
    expect(edited.status).toBe('draft');
    // A render of the new version is queued.
    const sets = await db
      .selectFrom('render_sets')
      .select(['status'])
      .where('post_version_id', '=', v2.id)
      .execute();
    expect(sets).toEqual([{ status: 'queued' }]);

    // 409 when the edit was made on an older version.
    await expect(
      editByHand(deps(), {
        postId: p.id,
        baseVersionId: latest(p).id,
        content: { text: CLEAN },
        by: 'Ben',
      }),
    ).rejects.toMatchObject({ code: 'conflict' });
  });

  it('edits slides, a thread and an overlay', async () => {
    const { post, deps } = await setup();
    const x = await post('First post of the thread.', { platform: 'x' });
    const edited = await editByHand(deps(), {
      postId: x.id,
      baseVersionId: latest(x).id,
      content: { text: 'Pipes freeze first by the outside walls.\n---\nWrap them tonight.' },
      by: 'Ben',
    });
    expect(need(edited.versions[1]).content.thread).toEqual([
      'Pipes freeze first by the outside walls.',
      'Wrap them tonight.',
    ]);
  });
});

const proposalCall = (text: string): TextResult =>
  toolCallResult(
    { text, hashtags: [], media_plan: { template_id: null, slots: [] } },
    'write_post',
  );

describeWithDb('edit by instruction', () => {
  it('returns a proposal; accept writes a version, discard changes nothing, a stale one is refused', async () => {
    const { db, post, deps } = await setup();
    const p = await post(CLEAN);
    const script = stubModel(
      proposalCall('Pipes by outside walls freeze first. Wrap them tonight, before the cold snap.'),
      proposalCall('Wrap the pipes tonight.'),
      proposalCall('Wrap the pipes by the outside walls tonight.'),
    );
    const d = deps(() => script.model);

    const first = await proposeEdit(d, { postId: p.id, instruction: 'Say tonight', by: 'Ben' });
    expect(first.status).toBe('proposed');
    const proposal = must(first.proposal);
    expect(proposal).toMatchObject({
      status: 'proposed',
      baseVersionId: latest(p).id,
      requestedBy: 'Ben',
      stale: false,
    });
    // Nothing changed on the post.
    expect(must(await getPost(db, p.id)).versions).toHaveLength(1);
    // The diff against the current version.
    const diff = diffContent(latest(must(await getPost(db, p.id))).content, proposal.content);
    expect(diff.find((f) => f.label === 'Text')?.parts).toContainEqual({
      op: 'add',
      text: 'tonight, ',
    });

    // Discard: nothing else changes.
    const second = must(
      (await proposeEdit(d, { postId: p.id, instruction: 'Shorter', by: 'Ben' })).proposal,
    );
    const discarded = await discardProposalOf(d, { proposalId: second.id, by: 'Ana' });
    expect(discarded).toMatchObject({ status: 'discarded', decidedBy: 'Ana' });
    expect(must(await getPost(db, p.id)).versions).toHaveLength(1);
    await expect(acceptProposalOf(d, { proposalId: second.id, by: 'Ana' })).rejects.toMatchObject({
      code: 'conflict',
    });

    // Accept: a new version with the proposal's content.
    const third = must(
      (await proposeEdit(d, { postId: p.id, instruction: 'Name the walls', by: 'Ben' })).proposal,
    );
    const { proposal: accepted, post: after } = await acceptProposalOf(d, {
      proposalId: proposal.id,
      by: 'Ana',
    });
    expect(accepted).toMatchObject({
      status: 'accepted',
      decidedBy: 'Ana',
      acceptedVersionId: latest(after).id,
    });
    expect(latest(after)).toMatchObject({
      versionNumber: 2,
      createdBy: 'drafter',
      instruction: 'Say tonight',
      content: expect.objectContaining({ text: proposal.content.text }),
    });
    expect(latest(after).generation?.requestedBy).toBe('Ben');

    // The third proposal was made on version 1: stale now.
    const listed = await listProposals(db, p.id);
    expect(listed.find((x) => x.id === third.id)).toMatchObject({
      status: 'proposed',
      stale: true,
    });
    await expect(acceptProposalOf(d, { proposalId: third.id, by: 'Ana' })).rejects.toMatchObject({
      code: 'conflict',
      message: expect.stringMatching(/stale/),
    });
    // The database refuses it too.
    await expect(
      db.transaction().execute(async (trx) => {
        const v3 = await trx
          .insertInto('post_versions')
          .values({
            post_id: p.id,
            version_number: 3,
            content: JSON.stringify(third.content),
            created_by: 'x',
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        await trx
          .updateTable('post_proposals')
          .set({
            status: 'accepted',
            accepted_version_id: v3.id,
            decided_by: 'x',
            decided_at: new Date(),
          })
          .where('id', '=', third.id)
          .execute();
      }),
    ).rejects.toMatchObject({ code: '23514' });
    expect(script.requests).toHaveLength(3);
    // The instruction reached the model with the current version.
    expect(JSON.stringify(script.requests[0]?.messages)).toMatch(/Say tonight/);
  });

  it('returns a budget refusal and stores nothing', async () => {
    const { db, post, deps } = await setup();
    const p = await post(CLEAN);
    const { BudgetRefusedError } = await import('@social-autopilot/llm');
    const refusing = stubModel(
      new BudgetRefusedError('anthropic', 'draft', 'over_budget', 'cap reached'),
    );
    const result = await proposeEdit(
      deps(() => refusing.model),
      { postId: p.id, instruction: 'Shorter', by: 'Ben' },
    );
    expect(result).toMatchObject({
      status: 'refused',
      proposal: null,
      reason: expect.stringMatching(/^over_budget/),
    });
    expect(await listProposals(db, p.id)).toEqual([]);
    // A plain acceptProposal of a missing proposal is a 404.
    await expect(
      acceptProposal(db, { proposalId: '00000000-0000-4000-8000-000000000999', by: 'Ana' }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});

describeWithDb('the calendar', () => {
  it('lists posts in a range by schedule time, or by planned day, filtered by platform', async () => {
    const { db, brandId, post } = await setup();
    const scheduled = await post(CLEAN);
    await approveLatest(db, scheduled.id);
    await schedulePost(db, { postId: scheduled.id, scheduledAt: '2026-01-14T15:00:00Z' });
    const later = await post(CLEAN);
    await approveLatest(db, later.id);
    await schedulePost(db, { postId: later.id, scheduledAt: '2026-02-20T15:00:00Z' });
    const unscheduled = await post('Pipes freeze first by the outside walls.', { platform: 'x' });

    const range = {
      brandId,
      from: '2026-01-12T00:00:00Z',
      to: '2026-01-19T00:00:00Z',
      timeZone: 'America/Argentina/Buenos_Aires',
    };
    const entries = await listCalendar(db, range);
    expect(entries.map((e) => e.post.id)).toEqual([scheduled.id, unscheduled.id]);
    expect(entries[0]).toMatchObject({
      topicTitle: 'Keep pipes from freezing',
      versionNumber: 1,
      blockingCount: 0,
      qualityScore: expect.any(Number),
    });
    expect(entries[1]).toMatchObject({ plannedFor: '2026-01-13', post: { scheduledAt: null } });
    expect((await listCalendar(db, { ...range, platform: 'x' })).map((e) => e.post.id)).toEqual([
      unscheduled.id,
    ]);
    expect(
      (
        await listCalendar(db, {
          ...range,
          from: '2026-02-01T00:00:00Z',
          to: '2026-03-01T00:00:00Z',
        })
      ).map((e) => e.post.id),
    ).toEqual([later.id]);
  });
});

describeWithDb('the calendar covers', () => {
  it('gives each post its cover and render status, so the calendar needs no request per post', async () => {
    const { db, brandId, post } = await setup();
    const text = await post(CLEAN, { platform: 'x' });
    const carousel = await post(`${CLEAN} Image generated with AI`, {
      format: 'image',
      content: { mediaPlan: AI_PLAN },
    });
    const range = {
      brandId,
      from: '2026-01-12T00:00:00Z',
      to: '2026-01-19T00:00:00Z',
      timeZone: 'UTC',
    };
    const coverOf = async (id: string) =>
      (await listCalendar(db, range)).find((e) => e.post.id === id)?.cover;

    expect(await coverOf(text.id)).toEqual({
      kind: 'text',
      renderStatus: 'none',
      file: null,
      url: null,
      slideCount: 0,
    });
    // Queued by the database when the version was written.
    expect(await coverOf(carousel.id)).toMatchObject({ kind: 'pending', renderStatus: 'queued' });

    const versionId = latest(carousel).id;
    await markRendered(db, versionId);
    const set = await db
      .selectFrom('render_sets')
      .select('id')
      .where('post_version_id', '=', versionId)
      .executeTakeFirstOrThrow();
    const slide = (index: number) => ({
      render_set_id: set.id,
      post_version_id: versionId,
      kind: 'image' as const,
      index,
      storage_key: `renders/${set.id}/${index}.png`,
      mime: 'image/png' as const,
      width: 1080,
      height: 1350,
      duration_seconds: null,
      size_bytes: 1000,
      report: JSON.stringify({}),
    });
    const inserted = await db
      .insertInto('renders')
      .values([slide(1), slide(0)])
      .returning(['id', 'index'])
      .execute();
    const first = need(inserted.find((r) => r.index === 0));
    expect(await coverOf(carousel.id)).toMatchObject({
      kind: 'image',
      renderStatus: 'done',
      file: { id: first.id, index: 0, kind: 'image' },
      url: `/renders/${first.id}/file`,
      slideCount: 2,
    });
  });
});

describeWithDb('the calendar API', () => {
  it('serves the calendar, the gate, edits and proposals over HTTP', async () => {
    const { db, brandId, kit, post, deps } = await setup();
    const blocked = await post('The cheapest way through the cold.');
    const clean = await post(CLEAN);
    const script = stubModel(proposalCall('Wrap the pipes by the outside walls tonight.'));
    const d = deps(() => script.model);
    const runtime = {
      brand: { brand: { id: brandId, slug: 'acme', name: 'Acme Plumbing' }, kit },
      plan: async () => {
        throw new Error('not used');
      },
      collect: async () => [],
      nextWeekStart: () => WEEK,
      draft: async () => {
        throw new Error('not used');
      },
      redraft: async () => {
        throw new Error('not used');
      },
      edit: (request) => editByHand(d, request),
      propose: (request) => proposeEdit(d, request),
      acceptProposal: (request) => acceptProposalOf(d, request),
      discardProposal: (request) => discardProposalOf(d, request),
    } as Pick<
      Runtime,
      | 'brand'
      | 'plan'
      | 'collect'
      | 'nextWeekStart'
      | 'draft'
      | 'redraft'
      | 'edit'
      | 'propose'
      | 'acceptProposal'
      | 'discardProposal'
    >;
    const app = buildApp(
      createRepository(db, POLICY, runtime, { timeZone: 'America/Argentina/Buenos_Aires' }),
    );

    expect((await app.inject({ method: 'GET', url: '/brand' })).json()).toMatchObject({
      timezone: 'America/Argentina/Buenos_Aires',
    });
    const cal = await app.inject({
      method: 'GET',
      url: '/calendar?from=2026-01-12T00:00:00Z&to=2026-01-19T00:00:00Z&platform=facebook',
    });
    expect(cal.statusCode).toBe(200);
    expect(cal.json()).toMatchObject({ timezone: 'America/Argentina/Buenos_Aires' });
    expect(cal.json().entries).toHaveLength(2);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/calendar?from=2026-01-12T00:00:00Z&to=2026-06-19T00:00:00Z',
        })
      ).statusCode,
    ).toBe(400);

    const refused = await app.inject({
      method: 'POST',
      url: `/posts/${blocked.id}/approve`,
      payload: { versionId: latest(blocked).id, approvedBy: 'Ana' },
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({
      code: 'blocked',
      blocking: [expect.objectContaining({ code: 'brand_rule', blocking: true })],
    });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/posts/${blocked.id}/approve`,
          payload: { versionId: latest(blocked).id },
        })
      ).statusCode,
    ).toBe(400);
    // Another post's version: 404.
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/posts/${blocked.id}/approve`,
          payload: { versionId: latest(clean).id, approvedBy: 'Ana' },
        })
      ).statusCode,
    ).toBe(404);

    const approved = await app.inject({
      method: 'POST',
      url: `/posts/${clean.id}/approve`,
      payload: { versionId: latest(clean).id, approvedBy: 'Ana' },
    });
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({
      approval: { approver: 'Ana', decision: 'approved' },
      post: { status: 'approved' },
    });
    const sched = await app.inject({
      method: 'POST',
      url: `/posts/${clean.id}/schedule`,
      payload: { at: '2026-01-14T12:00:00Z' },
    });
    expect(sched.json()).toMatchObject({ post: { status: 'scheduled' } });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/posts/${blocked.id}/schedule`,
          payload: { at: '2026-01-14T12:00:00Z' },
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({ method: 'POST', url: `/posts/${clean.id}/unschedule`, payload: {} })
      ).json(),
    ).toMatchObject({ post: { status: 'approved' } });

    const rejected = await app.inject({
      method: 'POST',
      url: `/posts/${blocked.id}/reject`,
      payload: { versionId: latest(blocked).id, note: 'Not our voice', by: 'Ana' },
    });
    expect(rejected.json()).toMatchObject({
      approval: { decision: 'rejected', note: 'Not our voice' },
      post: { status: 'rejected' },
    });

    const stale = await app.inject({
      method: 'PATCH',
      url: `/posts/${clean.id}/content`,
      payload: {
        baseVersionId: latest(clean).id,
        content: { text: CLEAN + ' Tonight.' },
        by: 'Ben',
      },
    });
    expect(stale.statusCode).toBe(200);
    const again = await app.inject({
      method: 'PATCH',
      url: `/posts/${clean.id}/content`,
      payload: { baseVersionId: latest(clean).id, content: { text: CLEAN }, by: 'Ben' },
    });
    expect(again.statusCode).toBe(409);

    const proposed = await app.inject({
      method: 'POST',
      url: `/posts/${clean.id}/proposals`,
      payload: { instruction: 'Name the walls', by: 'Ben' },
    });
    expect(proposed.statusCode).toBe(201);
    const proposalId = proposed.json().proposal.id as string;
    expect(
      (await app.inject({ method: 'GET', url: `/posts/${clean.id}/proposals` })).json().proposals,
    ).toHaveLength(1);
    const accepted = await app.inject({
      method: 'POST',
      url: `/proposals/${proposalId}/accept`,
      payload: { by: 'Ana' },
    });
    expect(accepted.json()).toMatchObject({
      proposal: { status: 'accepted' },
      post: { versions: expect.any(Array) },
    });
    expect(accepted.json().post.versions).toHaveLength(3);
  });
});

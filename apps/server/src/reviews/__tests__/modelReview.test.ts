import { expect, it } from 'vitest';
import type { TextModel } from '@social-autopilot/llm';
import { BudgetRefusedError, ModelConfigError } from '@social-autopilot/llm';
import { describeWithDb, useTestDatabase } from '../../__tests__/helpers/db.js';
import { need, stubModel, toolCallResult } from '../../__tests__/helpers/llm.js';
import { loadExampleKit } from '../../planner/__tests__/fixtures.js';
import { addVersion, approveVersion, createPost, getPost } from '../../store/index.js';
import { approvedTopic, brand } from '../../store/__tests__/fixtures.js';
import type { ReviewDeps } from '../modelReview.js';
import { SCORE_POST_TOOL, reviewPendingVersions } from '../modelReview.js';

const getDb = useTestDatabase();

const scores = (hook = 4) =>
  toolCallResult(
    {
      hook: { score: hook, reason: 'Opens on the risk.\nSecond line dropped.' },
      clarity: { score: 5, reason: 'One idea.' },
      voice: { score: 3, reason: 'A little stiff.' },
    },
    SCORE_POST_TOOL,
  );

async function setup() {
  const db = getDb();
  const b = await brand(db);
  const kit = await loadExampleKit();
  const topic = await approvedTopic(db, b.id);
  const post = await createPost(db, {
    topicId: topic.id,
    platform: 'facebook',
    format: 'text',
    content: { text: 'Pipes by outside walls freeze first.', media: [], hashtags: [] },
    createdBy: 'drafter',
  });
  const deps = (model: () => TextModel, drafter: string | null = 'openai'): ReviewDeps => ({
    db,
    brand: { id: b.id, name: b.name },
    kit,
    model,
    drafterProvider: () => drafter,
  });
  return { db, post, deps };
}

const reviewOf = async (db: ReturnType<typeof getDb>, postId: string) => {
  const review = (await getPost(db, postId))?.versions.at(-1)?.review;
  if (!review) throw new Error('no review');
  return review;
};

describeWithDb('model review (the check step)', () => {
  it('scores the latest draft version once, as info notes that never block or count', async () => {
    const { db, post, deps } = await setup();
    const before = await reviewOf(db, post.id);
    expect(before.checks.find((c) => c.source === 'model')).toMatchObject({
      code: 'model_review',
      severity: 'info',
      blocking: false,
    });

    const script = stubModel(scores(2));
    expect(await reviewPendingVersions(deps(() => script.model))).toBe(1);
    // Once per version: nothing left to review.
    expect(await reviewPendingVersions(deps(() => script.model))).toBe(0);
    expect(script.requests).toHaveLength(1);
    const request = need(script.requests[0]);
    expect(request.toolChoice).toEqual({ name: SCORE_POST_TOOL });
    expect(JSON.stringify(request.messages)).toMatch(/Pipes by outside walls freeze first/);

    const review = await reviewOf(db, post.id);
    expect(review.modelReview).toMatchObject({
      status: 'done',
      model: 'anthropic/stub-model',
      scores: {
        hook: { score: 2, reason: 'Opens on the risk.' },
        clarity: { score: 5 },
        voice: { score: 3 },
      },
      sameProvider: false,
    });
    const model = review.checks.filter((c) => c.source === 'model');
    expect(model.map((c) => c.code)).toEqual(['model_hook', 'model_clarity', 'model_voice']);
    expect(model.every((c) => c.severity === 'info' && !c.blocking)).toBe(true);
    expect(review.blocking).toEqual([]);
    // The score is the same with or without the model's opinion.
    expect(review.qualityScore).toBe(before.qualityScore);
    await expect(
      approveVersion(db, { postVersionId: need(post.versions[0]).id, approver: 'ana' }),
    ).resolves.toBeDefined();
  });

  it('notes a reviewer from the drafter’s own provider', async () => {
    const { db, post, deps } = await setup();
    await reviewPendingVersions(deps(() => stubModel(scores()).model, 'anthropic'));
    const review = await reviewOf(db, post.id);
    expect(review.modelReview?.sameProvider).toBe(true);
    expect(review.checks.some((c) => c.id === 'model:provider')).toBe(true);
  });

  it('skips with an info note when the check step is not configured, and makes no call', async () => {
    const { db, post, deps } = await setup();
    await reviewPendingVersions(
      deps(() => {
        throw new ModelConfigError('The check step has no model: not configured');
      }),
    );
    const review = await reviewOf(db, post.id);
    expect(review.modelReview).toMatchObject({
      status: 'skipped',
      scores: null,
      reason: expect.stringMatching(/not configured/),
    });
    expect(review.checks.find((c) => c.source === 'model')).toMatchObject({
      severity: 'info',
      blocking: false,
    });
  });

  it('records a budget refusal and a failure without blocking, on the latest version only', async () => {
    const { db, post, deps } = await setup();
    await addVersion(db, {
      postId: post.id,
      content: { text: 'Wrap the pipes tonight.', media: [], hashtags: [] },
      createdBy: 'Ben',
    });
    const refusing = stubModel(
      new BudgetRefusedError('anthropic', 'check', 'over_budget', 'cap reached'),
    );
    expect(await reviewPendingVersions(deps(() => refusing.model))).toBe(1);
    const review = await reviewOf(db, post.id);
    expect(review.modelReview).toMatchObject({
      status: 'refused',
      reason: expect.stringMatching(/^over_budget/),
    });
    expect(review.blocking).toEqual([]);
    expect(need((await getPost(db, post.id))?.versions[0]).review?.modelReview).toBeNull();

    await addVersion(db, {
      postId: post.id,
      content: { text: 'Wrap the pipes by the walls tonight.', media: [], hashtags: [] },
      createdBy: 'Ben',
    });
    await reviewPendingVersions(deps(() => stubModel(new Error('boom')).model));
    expect((await reviewOf(db, post.id)).modelReview).toMatchObject({
      status: 'failed',
      reason: 'Error: boom',
    });
  });
});

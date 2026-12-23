import { expect, it } from 'vitest';
import type { BrandKit } from '@social-autopilot/core';
import {
  AuthError,
  DATA_BLOCK_RULES,
  DEFAULT_PRICES,
  ModelConfigError,
  ServerError,
  createAnthropicTextModel,
  priceKey,
} from '@social-autopilot/llm';
import type { TextModel } from '@social-autopilot/llm';
import { describeWithDb, useTestDatabase } from '../../__tests__/helpers/db.js';
import { need, proposals, stubModel, toolCallResult } from '../../__tests__/helpers/llm.js';
import type { BudgetPolicy } from '../../config.js';
import { createStoreBudget } from '../../llm/budget.js';
import { StoreError, decideTopic, insertSignal, listTopics } from '../../store/index.js';
import { brand } from '../../store/__tests__/fixtures.js';
import { runPlanner } from '../planner.js';
import { loadExampleKit } from './fixtures.js';

const getDb = useTestDatabase();
const WEEK = '2026-01-12';

async function setup() {
  const db = getDb();
  const b = await brand(db);
  const kit: BrandKit = await loadExampleKit();
  const { signal: s1 } = await insertSignal(db, {
    brandId: b.id,
    source: 'manual',
    externalKey: 'manual:cold',
    summary: 'Cold snap expected next week',
    observedAt: '2026-01-07T10:00:00Z',
  });
  const { signal: s2 } = await insertSignal(db, {
    brandId: b.id,
    source: 'manual',
    externalKey: 'manual:old',
    summary: 'Too old to be offered',
    observedAt: '2025-12-01T10:00:00Z',
  });
  const plan = (model: TextModel | (() => TextModel), force = false) =>
    runPlanner(
      {
        db,
        brand: { id: b.id, name: b.name },
        kit,
        model: typeof model === 'function' ? model : () => model,
        now: () => new Date('2026-01-08T09:00:00Z'),
      },
      { weekStart: WEEK, force, trigger: 'api' },
    );
  return { db, brandId: b.id, kit, s1, s2, plan };
}

describeWithDb('weekly planner', () => {
  it('stores 5–9 proposed topics linked to the signals they cite', async () => {
    const { db, brandId, s1, plan } = await setup();
    const { model, requests } = stubModel(
      toolCallResult(proposals([{}, { signal_ids: ['s1', 's42'] }, { signal_ids: [] }])),
    );
    const { run, topics } = await plan(model);

    expect(run).toMatchObject({
      status: 'succeeded',
      trigger: 'api',
      promptVersion: 'plan.v1',
      model: 'anthropic/stub-model',
      topicsCreated: 4,
      topicsReplaced: 0,
      rejectedTopics: [
        { title: 'Winter tip 3', reason: 'cites no signal and is not marked evergreen' },
      ],
    });
    expect(run.attempts).toEqual([{ at: '2026-01-08T09:00:00.000Z', error: null }]);
    expect(topics.every((t) => t.status === 'proposed' && t.signalIds[0] === s1.id)).toBe(true);
    const stored = await listTopics(db, brandId, WEEK);
    expect(stored.map((t) => t.plannedFor)).toEqual([
      '2026-01-12',
      '2026-01-13',
      '2026-01-15',
      '2026-01-16',
    ]);
    const flagged = stored.find((t) => t.title === 'Winter tip 2');
    expect(flagged?.payload).toMatchObject({
      flags: [{ code: 'unknown_signal_ids' }],
      planRunId: run.id,
    });

    const [request] = requests;
    expect(request?.toolChoice).toEqual({ name: 'propose_topics' });
    expect(request?.system).toContain(DATA_BLOCK_RULES);
    expect(request?.system).not.toContain('Cold snap');
    const user = request?.messages[0];
    expect(user?.role === 'user' && user.content).toContain('Cold snap expected next week');
    // Signals older than two weeks before the planned week are not offered.
    expect(user?.role === 'user' && user.content).not.toContain('Too old to be offered');
  });

  it('needs force to replace proposed topics and never touches decided ones', async () => {
    const { db, brandId, plan } = await setup();
    const first = await plan(stubModel(toolCallResult(proposals())).model);
    const keep = need(first.topics[0]);
    const drop = need(first.topics[1]);
    await decideTopic(db, {
      topicId: keep.id,
      decision: 'approved',
      decidedBy: 'ana@example.com',
    });
    await decideTopic(db, {
      topicId: drop.id,
      decision: 'rejected',
      decidedBy: 'ana@example.com',
      note: 'We posted this last month.',
    });

    // Without force: refused before any model call.
    const idle = stubModel();
    await expect(plan(idle.model)).rejects.toMatchObject({ code: 'conflict' });
    await expect(plan(idle.model)).rejects.toBeInstanceOf(StoreError);
    expect(idle.requests).toHaveLength(0);

    const forced = stubModel(
      toolCallResult(proposals([{ title: 'Fresh 1' }, { title: 'Fresh 2' }, {}, {}, {}])),
    );
    const second = await plan(forced.model, true);
    expect(second.run).toMatchObject({ status: 'succeeded', force: true, topicsReplaced: 3 });
    const week = await listTopics(db, brandId, WEEK);
    expect(week.filter((t) => t.status === 'approved').map((t) => t.id)).toEqual([keep.id]);
    expect(week.filter((t) => t.status === 'rejected').map((t) => t.id)).toEqual([drop.id]);
    expect(week.filter((t) => t.status === 'proposed')).toHaveLength(5);
    // The decided topics and the rejection note go back to the model as history.
    const user = forced.requests[0]?.messages[0];
    expect(user?.role === 'user' && user.content).toContain('We posted this last month.');
  });

  it('retries once after a model error and records both attempts', async () => {
    const { plan } = await setup();
    const { model, requests } = stubModel(
      new ServerError('anthropic: overloaded', { provider: 'anthropic', status: 529 }),
      toolCallResult(proposals()),
    );
    const { run } = await plan(model);
    expect(run.status).toBe('succeeded');
    expect(run.attempts.map((a) => a.error)).toEqual(['ServerError: anthropic: overloaded', null]);
    expect(requests).toHaveLength(2);
  });

  it('tells the model what was wrong with its output on the retry', async () => {
    const { plan } = await setup();
    const { model, requests } = stubModel(
      toolCallResult({ topics: proposals().topics.slice(0, 2) }),
      toolCallResult(proposals()),
    );
    const { run } = await plan(model);
    expect(run.status).toBe('succeeded');
    expect(run.attempts[0]?.error).toMatch(/invalid propose_topics input: topics/);
    const retry = requests[1]?.messages ?? [];
    expect(retry.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
    const feedback = retry[2];
    expect(feedback?.role === 'tool' && feedback.content).toMatch(/^Not accepted: invalid/);
  });

  it('fails after the second bad output, storing nothing', async () => {
    const { db, brandId, plan } = await setup();
    const { model, requests } = stubModel(
      toolCallResult({ topics: [] }),
      toolCallResult(proposals(), 'something_else'),
    );
    const { run } = await plan(model);
    expect(run.status).toBe('failed');
    expect(run.reason).toMatch(/did not call propose_topics/);
    expect(run.attempts).toHaveLength(2);
    expect(requests).toHaveLength(2);
    expect(await listTopics(db, brandId, WEEK)).toEqual([]);
  });

  it('does not retry errors a retry cannot fix', async () => {
    const { plan } = await setup();
    const { model, requests } = stubModel(
      new AuthError('anthropic: invalid x-api-key', { provider: 'anthropic', status: 401 }),
    );
    const { run } = await plan(model);
    expect(run).toMatchObject({ status: 'failed', reason: expect.stringMatching(/AuthError/) });
    expect(requests).toHaveLength(1);
  });

  it('records a run that fails because the plan step has no model', async () => {
    const { plan } = await setup();
    const { run } = await plan(() => {
      throw new ModelConfigError('The plan step has no model: ANTHROPIC_API_KEY is not set');
    });
    expect(run).toMatchObject({
      status: 'failed',
      model: null,
      reason: expect.stringMatching(/ANTHROPIC_API_KEY is not set/),
    });
  });

  it('records a budget refusal with its reason and makes no call', async () => {
    const { db, brandId, plan } = await setup();
    const calls: string[] = [];
    const modelUnder = (policy: BudgetPolicy) =>
      createAnthropicTextModel({
        model: 'claude-sonnet-5-6',
        apiKey: 'test-key-not-real',
        step: 'plan',
        budget: createStoreBudget(db, policy, brandId),
        price: DEFAULT_PRICES[priceKey('anthropic', 'claude-sonnet-5-6')],
        fetch: async (url) => {
          calls.push(url);
          throw new Error('no network in tests');
        },
      });

    const overCap = await plan(
      modelUnder({ weeklyCapUsd: 0.0001, aiEnabled: true, disabledSteps: [] }),
    );
    expect(overCap.run.status).toBe('refused');
    expect(overCap.run.reason).toMatch(/^over_budget: .*weekly cap/);
    expect(overCap.run.attempts).toHaveLength(1);

    const off = await plan(
      modelUnder({ weeklyCapUsd: 5, aiEnabled: true, disabledSteps: ['plan'] }),
    );
    expect(off.run.reason).toMatch(/^step_disabled: /);

    expect(calls).toEqual([]);
    expect(await db.selectFrom('cost_entries').selectAll().execute()).toEqual([]);
    expect(await db.selectFrom('budget_reservations').selectAll().execute()).toEqual([]);
  });
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BudgetStatus, DraftRun, PlanRun, PostSummary, Topic } from '@social-autopilot/core';
import {
  budgetStatusSchema,
  draftsResponseSchema,
  postListResponseSchema,
} from '@social-autopilot/core';
import type { AppDeps } from '../app.js';
import { buildApp, stripApiPrefix } from '../app.js';
import { StoreError } from '../store/errors.js';

const post: PostSummary = {
  id: '00000000-0000-4000-8000-000000000001',
  brandId: '00000000-0000-4000-8000-000000000002',
  topicId: null,
  platform: 'instagram',
  format: 'carousel',
  status: 'draft',
  publishMode: 'api',
  scheduledAt: '2026-01-05T12:00:00.000Z',
  publishedAt: null,
  createdAt: '2026-01-01T09:00:00.000Z',
};

const budget: BudgetStatus = {
  brandId: post.brandId,
  weekStart: '2026-01-05',
  enabled: true,
  disabledSteps: ['render'],
  capUsd: 5,
  spentUsd: 1.25,
  reservedUsd: 0.5,
  remainingUsd: 3.25,
};

const unused = () => Promise.reject(new Error('not used in this test'));

const deps = (overrides: Partial<AppDeps> = {}): AppDeps => ({
  ping: async () => undefined,
  listPosts: async () => [post],
  getBudget: async (brandId) => (brandId === post.brandId ? budget : null),
  nextWeekStart: () => '2026-01-12',
  listTopics: unused,
  decideTopic: unused,
  updateTopic: unused,
  runPlan: unused,
  listPlanRuns: unused,
  createNote: unused,
  listNotes: unused,
  runSources: unused,
  listDrafts: unused,
  getPost: unused,
  draftTopic: unused,
  redraftPost: unused,
  ...overrides,
});

const topicId = '00000000-0000-4000-8000-000000000003';

const refusedRun: PlanRun = {
  id: '00000000-0000-4000-8000-000000000004',
  brandId: post.brandId,
  weekStart: '2026-01-12',
  status: 'refused',
  trigger: 'api',
  force: false,
  promptVersion: 'plan.v1',
  model: 'anthropic/claude-sonnet-5-6',
  reason: 'over_budget: weekly cap reached',
  attempts: [{ at: '2026-01-08T09:00:00.000Z', error: 'BudgetRefusedError: weekly cap reached' }],
  topicsCreated: 0,
  topicsReplaced: 0,
  rejectedTopics: [],
  startedAt: '2026-01-08T09:00:00.000Z',
  finishedAt: '2026-01-08T09:00:01.000Z',
};

describe('HTTP API', () => {
  it('GET /health reports ok when the database answers', async () => {
    const response = await buildApp(deps()).inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok', database: 'up' });
  });

  it('GET /health returns 503 when the database is down', async () => {
    const app = buildApp(deps({ ping: async () => Promise.reject(new Error('down')) }));
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: 'degraded', database: 'down' });
  });

  it('GET /posts returns posts in the shared response shape', async () => {
    const response = await buildApp(deps()).inject({ method: 'GET', url: '/posts' });
    expect(response.statusCode).toBe(200);
    expect(postListResponseSchema.parse(response.json())).toEqual({ posts: [post] });
  });

  it('GET /budget returns the brand week: cap, spent, remaining, switches', async () => {
    const response = await buildApp(deps()).inject({
      method: 'GET',
      url: `/budget?brandId=${post.brandId}`,
    });
    expect(response.statusCode).toBe(200);
    expect(budgetStatusSchema.parse(response.json())).toEqual(budget);
  });

  it('GET /budget needs a brand id and a known brand', async () => {
    const app = buildApp(deps());
    expect((await app.inject({ method: 'GET', url: '/budget' })).statusCode).toBe(400);
    const unknown = await app.inject({
      method: 'GET',
      url: '/budget?brandId=00000000-0000-4000-8000-000000000009',
    });
    expect(unknown.statusCode).toBe(404);
  });

  it('GET /budget defaults to the loaded brand', async () => {
    const app = buildApp(
      deps({
        brand: { id: post.brandId, slug: 'example', name: 'Acme Plumbing', audiences: [] },
      }),
    );
    const response = await app.inject({ method: 'GET', url: '/budget' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(budget);
  });
});

describe('topics and planner API', () => {
  const brand = { id: post.brandId, slug: 'example', name: 'Acme Plumbing', audiences: [] };

  it('GET /topics defaults to next week and the loaded brand', async () => {
    let asked: string[] = [];
    const app = buildApp(
      deps({
        brand,
        listTopics: async (brandId, weekStart) => {
          asked = [brandId, weekStart];
          return { weekStart, topics: [], signals: [], latestRun: null };
        },
      }),
    );
    const response = await app.inject({ method: 'GET', url: '/topics' });
    expect(response.statusCode).toBe(200);
    expect(asked).toEqual([post.brandId, '2026-01-12']);
    const bad = await app.inject({ method: 'GET', url: '/topics?weekStart=2026-01-13' });
    expect(bad.statusCode).toBe(400);
  });

  it('maps a decision on a decided topic to 409 and a missing one to 404', async () => {
    const app = buildApp(
      deps({
        decideTopic: async (id) => {
          throw id === topicId
            ? new StoreError('conflict', `topic ${id} was already decided (approved)`)
            : new StoreError('not_found', `topic ${id} not found`);
        },
      }),
    );
    const body = { decision: 'rejected', decidedBy: 'ana@example.com' };
    const decided = await app.inject({
      method: 'POST',
      url: `/topics/${topicId}/decision`,
      payload: body,
    });
    expect(decided.statusCode).toBe(409);
    expect(decided.json()).toMatchObject({ code: 'conflict' });
    const missing = await app.inject({
      method: 'POST',
      url: '/topics/00000000-0000-4000-8000-00000000000f/decision',
      payload: body,
    });
    expect(missing.statusCode).toBe(404);
    const notAnId = await app.inject({
      method: 'POST',
      url: '/topics/nope/decision',
      payload: body,
    });
    expect(notAnId.statusCode).toBe(400);
  });

  it('POST /plan/run surfaces a budget refusal with its reason', async () => {
    let input: unknown;
    const app = buildApp(
      deps({
        brand,
        runPlan: async (_brandId, args) => {
          input = args;
          return refusedRun;
        },
      }),
    );
    const response = await app.inject({ method: 'POST', url: '/plan/run', payload: {} });
    expect(response.statusCode).toBe(200);
    expect(input).toEqual({ weekStart: '2026-01-12', force: false });
    expect(response.json().run).toMatchObject({
      status: 'refused',
      reason: 'over_budget: weekly cap reached',
    });
    const conflict = buildApp(
      deps({
        brand,
        runPlan: async () => {
          throw new StoreError('conflict', 'week 2026-01-12 already has proposed topics');
        },
      }),
    );
    const again = await conflict.inject({ method: 'POST', url: '/plan/run', payload: {} });
    expect(again.statusCode).toBe(409);
    const unknownField = await app.inject({
      method: 'POST',
      url: '/plan/run',
      payload: { weekStart: '2026-01-12', force: true, extra: 1 },
    });
    expect(unknownField.statusCode).toBe(400);
  });

  it('PATCH /topics/:id passes the edit through', async () => {
    const updated = { id: topicId, title: 'New title' } as Topic;
    const app = buildApp(deps({ updateTopic: async () => updated }));
    const response = await app.inject({
      method: 'PATCH',
      url: `/topics/${topicId}`,
      payload: { title: 'New title' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(updated);
  });
});

describe('drafts API', () => {
  const brand = { id: post.brandId, slug: 'example', name: 'Acme Plumbing', audiences: [] };
  const refusedDraft: DraftRun = {
    id: '00000000-0000-4000-8000-000000000005',
    brandId: post.brandId,
    topicId,
    postId: null,
    kind: 'draft',
    trigger: 'api',
    status: 'refused',
    promptVersion: 'draft.v1',
    model: 'anthropic/claude-haiku-5-5',
    reason: 'step_disabled: the draft step is off',
    platforms: [{ platform: 'instagram', status: 'refused', postId: null, reason: 'step off' }],
    startedAt: '2026-01-08T09:00:00.000Z',
    finishedAt: '2026-01-08T09:00:01.000Z',
  };

  it('GET /posts?weekStart= returns the week of drafts; without it, the calendar list', async () => {
    let asked: string[] = [];
    const app = buildApp(
      deps({
        brand,
        listDrafts: async (brandId, weekStart) => {
          asked = [brandId, weekStart];
          return { weekStart, topics: [], signals: [] };
        },
      }),
    );
    const week = await app.inject({ method: 'GET', url: '/posts?weekStart=2026-01-12' });
    expect(draftsResponseSchema.parse(week.json())).toEqual({
      weekStart: '2026-01-12',
      topics: [],
      signals: [],
    });
    expect(asked).toEqual([post.brandId, '2026-01-12']);
    expect(
      (await app.inject({ method: 'GET', url: '/posts?weekStart=2026-01-13' })).statusCode,
    ).toBe(400);
    expect(
      postListResponseSchema.parse((await app.inject({ method: 'GET', url: '/posts' })).json()),
    ).toEqual({ posts: [post] });
  });

  it('POST /topics/:id/draft returns a refused run as 200 and maps conflicts to 409', async () => {
    const app = buildApp(deps({ draftTopic: async () => refusedDraft }));
    const refused = await app.inject({ method: 'POST', url: `/topics/${topicId}/draft` });
    expect(refused.statusCode).toBe(200);
    expect(refused.json()).toEqual({ run: refusedDraft });

    const busy = buildApp(
      deps({
        draftTopic: async () => {
          throw new StoreError('not_approved', `topic ${topicId} is proposed`);
        },
      }),
    );
    expect(
      (await busy.inject({ method: 'POST', url: `/topics/${topicId}/draft` })).statusCode,
    ).toBe(409);
    expect((await app.inject({ method: 'POST', url: '/topics/not-a-uuid/draft' })).statusCode).toBe(
      400,
    );
  });

  it('POST /posts/:id/redraft passes the body through; GET /posts/:id is 404 when missing', async () => {
    let body: unknown = null;
    const app = buildApp(
      deps({
        redraftPost: async (_id, b) => {
          body = b;
          return { run: { ...refusedDraft, kind: 'redraft', postId: post.id }, post: null };
        },
        getPost: async () => null,
      }),
    );
    const response = await app.inject({
      method: 'POST',
      url: `/posts/${post.id}/redraft`,
      payload: { instruction: 'Shorter', requestedBy: 'ana' },
    });
    expect(response.statusCode).toBe(200);
    expect(body).toEqual({ instruction: 'Shorter', requestedBy: 'ana' });
    expect((await app.inject({ method: 'GET', url: `/posts/${post.id}` })).statusCode).toBe(404);
  });
});

describe('the web app, served with the API under /api (the local app)', () => {
  const webDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-web-'));
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'index.html'), '<!doctype html><div id="root"></div>');
    writeFileSync(join(dir, 'assets', 'index-abc123.js'), 'console.log(1)');
    writeFileSync(join(dir, 'secret.txt'), 'not served');
    return dir;
  };

  it('serves index.html at / and the assets, and the API under /api only through the prefix', async () => {
    const dir = webDir();
    try {
      const app = buildApp(deps(), { web: { dir } });
      const index = await app.inject({ method: 'GET', url: '/' });
      expect(index.statusCode).toBe(200);
      expect(index.headers['content-type']).toMatch(/^text\/html/);
      expect(index.headers['cache-control']).toBe('no-cache');
      expect(index.body).toContain('id="root"');

      const asset = await app.inject({ method: 'GET', url: '/assets/index-abc123.js' });
      expect(asset.statusCode).toBe(200);
      expect(asset.headers['content-type']).toMatch(/^text\/javascript/);
      expect(asset.headers['cache-control']).toContain('immutable');

      const health = await app.inject({ method: 'GET', url: '/api/health' });
      expect(health.statusCode).toBe(200);
      expect(health.json()).toEqual({ status: 'ok', database: 'up' });
      const budget = await app.inject({
        method: 'GET',
        url: `/api/budget?brandId=${post.brandId}`,
      });
      expect(budget.statusCode).toBe(200);

      for (const url of [
        '/assets/missing.js',
        '/assets/..%2Fsecret.txt',
        '/assets/../secret.txt',
        '/secret.txt',
        '/index.html/../secret.txt',
      ]) {
        const response = await app.inject({ method: 'GET', url });
        expect(response.statusCode, url).toBe(404);
        expect(response.body, url).not.toContain('not served');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('strips only the /api prefix', () => {
    expect(stripApiPrefix('/api/health')).toBe('/health');
    expect(stripApiPrefix('/api')).toBe('/');
    expect(stripApiPrefix('/api?x=1')).toBe('/?x=1');
    expect(stripApiPrefix('/apis/x')).toBe('/apis/x');
    expect(stripApiPrefix('/assets/a.js')).toBe('/assets/a.js');
  });
});

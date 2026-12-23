import { describe, expect, it } from 'vitest';
import type { BudgetStatus, PostSummary } from '@social-autopilot/core';
import { budgetStatusSchema, postListResponseSchema } from '@social-autopilot/core';
import type { AppDeps } from '../app.js';
import { buildApp } from '../app.js';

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

const deps = (overrides: Partial<AppDeps> = {}): AppDeps => ({
  ping: async () => undefined,
  listPosts: async () => [post],
  getBudget: async (brandId) => (brandId === post.brandId ? budget : null),
  ...overrides,
});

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
});

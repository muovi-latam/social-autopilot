import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import type { TopicsResponse } from '@social-autopilot/core';
import { ModelConfigError } from '@social-autopilot/llm';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { textModel } from '../llm/models.js';
import { runPlanner } from '../planner/planner.js';
import { createRepository } from '../repository.js';
import { createRuntime } from '../runtime.js';
import { insertSignal } from '../store/index.js';
import { describeWithDb, useTestDatabase } from './helpers/db.js';
import { need, proposals, stubModel, toolCallResult } from './helpers/llm.js';

const getDb = useTestDatabase();
const ROOT = resolve(import.meta.dirname, '../../../..');

const configFor = (env: Record<string, string>) =>
  loadConfig({
    DATABASE_URL: 'postgres://unused/by-these-tests',
    NODE_ENV: 'production',
    BRAND_KIT_DIR: resolve(ROOT, 'brands/example'),
    BRAND_NAME: 'Acme Plumbing',
    MODELS_CONFIG: resolve(ROOT, 'models.example.yaml'),
    SOURCES_CONFIG: resolve(ROOT, 'does-not-exist.yaml'),
    ...env,
  });

describeWithDb('runtime', () => {
  it('upserts the brand by kit slug and fails only the steps whose key is missing', async () => {
    const db = getDb();
    const warnings: string[] = [];
    const options = {
      env: { ANTHROPIC_API_KEY: 'test-key-not-real' },
      log: () => undefined,
      warn: (m: string) => warnings.push(m),
    };
    const first = await createRuntime(configFor({}), db, options);
    const second = await createRuntime(configFor({ BRAND_NAME: 'Acme Plumbing Co' }), db, options);

    expect(first.brand.brand).toMatchObject({ slug: 'example', name: 'Acme Plumbing' });
    expect(second.brand.brand.id).toBe(first.brand.brand.id);
    expect(second.brand.brand.name).toBe('Acme Plumbing Co');
    expect(await db.selectFrom('brands').selectAll().execute()).toHaveLength(1);

    expect(textModel(first.models, 'plan')).toMatchObject({ provider: 'anthropic' });
    expect(() => textModel(first.models, 'check')).toThrow(ModelConfigError);
    expect(() => textModel(first.models, 'check')).toThrow(/GEMINI_API_KEY is not set/);
    expect(warnings.join('\n')).toMatch(/step check unavailable/);
    expect(warnings.join('\n')).toMatch(/only team notes will be collected/);
    expect(first.nextWeekStart(new Date('2026-01-08T09:00:00Z'))).toBe('2026-01-12');
  });

  it('starts without a models config in production and records why planning fails', async () => {
    const db = getDb();
    const runtime = await createRuntime(
      configFor({ MODELS_CONFIG: resolve(ROOT, 'missing-models.yaml') }),
      db,
      { env: {}, log: () => undefined, warn: () => undefined },
    );
    const { run } = await runtime.plan({ weekStart: '2026-01-12', force: false, trigger: 'api' });
    expect(run).toMatchObject({ status: 'failed', model: null });
    expect(run.reason).toMatch(/missing-models\.yaml not found/);
  });

  it('refuses to start in production without the quality lexicons; warns in development', async () => {
    const db = getDb();
    const lexiconFiles = { slop: resolve(ROOT, 'skills/_lib/missing-slop.json') };
    await expect(
      createRuntime(configFor({}), db, {
        env: {},
        log: () => undefined,
        warn: () => undefined,
        lexiconFiles,
      }),
    ).rejects.toThrow(/quality lexicons unavailable: .*missing-slop\.json/);
    const warnings: string[] = [];
    await createRuntime(configFor({ NODE_ENV: 'development' }), db, {
      env: {},
      log: () => undefined,
      warn: (m) => warnings.push(m),
      lexiconFiles,
    });
    expect(warnings.join('\n')).toMatch(/quality lexicons unavailable/);
  });

  it('serves the topic approval flow over HTTP', async () => {
    const db = getDb();
    const runtime = await createRuntime(configFor({}), db, {
      env: {},
      log: () => undefined,
      warn: () => undefined,
    });
    const brandId = runtime.brand.brand.id;
    await insertSignal(db, {
      brandId,
      source: 'rss',
      externalKey: 'rss:cold',
      summary: 'Cold snap expected next week',
      sourceUrl: 'https://news.example/cold-snap',
      observedAt: '2026-01-07T10:00:00Z',
    });
    const script = stubModel(toolCallResult(proposals()), toolCallResult(proposals()));
    const app = buildApp(
      createRepository(db, runtime.policy, {
        ...runtime,
        nextWeekStart: () => '2026-01-12',
        plan: (request) =>
          runPlanner(
            { db, brand: runtime.brand.brand, kit: runtime.brand.kit, model: () => script.model },
            request,
          ),
      }),
    );

    const planned = await app.inject({ method: 'POST', url: '/plan/run', payload: {} });
    expect(planned.json().run).toMatchObject({ status: 'succeeded', topicsCreated: 5 });

    const list = await app.inject({ method: 'GET', url: '/topics?weekStart=2026-01-12' });
    const body = list.json() as TopicsResponse;
    expect(body.topics).toHaveLength(5);
    expect(body.signals).toEqual([
      expect.objectContaining({
        summary: 'Cold snap expected next week',
        sourceUrl: 'https://news.example/cold-snap',
      }),
    ]);
    expect(body.latestRun?.status).toBe('succeeded');
    const first = need(body.topics[0]);
    const second = need(body.topics[1]);

    const edited = await app.inject({
      method: 'PATCH',
      url: `/topics/${first.id}`,
      payload: {
        title: 'Avoid a winter disaster',
        plannedFor: '2026-01-14',
        audience: 'homeowners',
      },
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json()).toMatchObject({
      title: 'Avoid a winter disaster',
      plannedFor: '2026-01-14',
    });
    expect(edited.json().payload.ruleViolations).toEqual([
      expect.objectContaining({ field: 'title', kind: 'banned_word', rule: 'disaster' }),
    ]);
    const outsideWeek = await app.inject({
      method: 'PATCH',
      url: `/topics/${first.id}`,
      payload: { plannedFor: '2026-01-19' },
    });
    expect(outsideWeek.statusCode).toBe(400);
    const unknownAudience = await app.inject({
      method: 'PATCH',
      url: `/topics/${first.id}`,
      payload: { audience: 'aliens' },
    });
    expect(unknownAudience.statusCode).toBe(400);

    const decide = (id: string, payload: object) =>
      app.inject({ method: 'POST', url: `/topics/${id}/decision`, payload });
    const approved = await decide(first.id, {
      decision: 'approved',
      decidedBy: 'ana@example.com',
    });
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({ status: 'approved', decidedBy: 'ana@example.com' });
    // Decisions are for proposed topics only, and final.
    expect(
      (await decide(first.id, { decision: 'rejected', decidedBy: 'ana@example.com' })).statusCode,
    ).toBe(409);
    expect((await decide(second.id, { decision: 'maybe', decidedBy: 'x' })).statusCode).toBe(400);
    const lateEdit = await app.inject({
      method: 'PATCH',
      url: `/topics/${first.id}`,
      payload: { title: 'Too late' },
    });
    expect(lateEdit.statusCode).toBe(409);

    // Proposed topics remain: a plain re-run is refused, a forced one replaces them.
    expect((await app.inject({ method: 'POST', url: '/plan/run', payload: {} })).statusCode).toBe(
      409,
    );
    const forced = await app.inject({ method: 'POST', url: '/plan/run', payload: { force: true } });
    expect(forced.json().run).toMatchObject({ status: 'succeeded', topicsReplaced: 4 });

    const note = await app.inject({
      method: 'POST',
      url: '/notes',
      payload: { text: 'We opened a second van route.', createdBy: 'ana@example.com' },
    });
    expect(note.statusCode).toBe(201);
    expect(note.json()).toMatchObject({ signalId: null, collectedAt: null, kind: 'event' });
    const notes = await app.inject({ method: 'GET', url: '/notes' });
    expect(notes.json().notes).toHaveLength(1);
    const runs = await app.inject({ method: 'POST', url: '/sources/run' });
    expect(runs.json().runs).toEqual([
      expect.objectContaining({ sourceId: 'team-notes', status: 'succeeded', signalsCreated: 1 }),
    ]);
  });
});

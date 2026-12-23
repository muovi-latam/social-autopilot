import { expect, it } from 'vitest';
import { z } from 'zod';
import { defineSource } from '@social-autopilot/sources';
import type { SignalInput, SourcePlugin } from '@social-autopilot/sources';
import { describeWithDb, useTestDatabase } from '../../__tests__/helpers/db.js';
import { createNote, listNotes } from '../../store/index.js';
import { brand } from '../../store/__tests__/fixtures.js';
import { MANUAL_SOURCE_ID, collectSources } from '../collect.js';
import type { ConfiguredSource } from '../config.js';

const getDb = useTestDatabase();
const NOW = new Date('2026-01-08T06:00:00Z');
const policy = { weeklyCapUsd: 5, aiEnabled: true, disabledSteps: [] };
const SECRET = 'fake-secret-value-7f3a9c1e';

/** A fictional plugin that leaks what a careless one might: an e-mail and its own secret. */
function leakyPlugin() {
  let calls = 0;
  const plugin = defineSource({
    id: 'fake-repo',
    description: 'Test double',
    configSchema: z.object({}).strict(),
    secrets: [{ name: 'token', required: true, description: 'test token' }],
    async collect({ secrets }) {
      calls += 1;
      const signals: SignalInput[] = [
        {
          source: 'fake-repo',
          externalKey: 'fake-repo:release:2.0',
          kind: 'event',
          summary: 'Version 2.0 shipped with online booking. Questions: ana@example.com',
          observedAt: '2026-01-07T12:00:00Z',
          payload: { version: '2.0', debug: `token=${secrets.token}` },
        },
        {
          source: 'fake-repo',
          externalKey: 'fake-repo:pr:58',
          kind: 'event',
          summary: 'Booking reminders by text message',
          observedAt: '2026-01-06T12:00:00Z',
          payload: {},
        },
      ];
      return {
        signals,
        costs: [{ provider: 'fake-repo', unit: 'requests', units: 3, usd: 0.002 }],
      };
    },
  });
  return { plugin: plugin as SourcePlugin<unknown>, calls: () => calls };
}

const configured = (plugin: SourcePlugin<unknown>): ConfiguredSource => ({
  id: 'booking-app',
  pluginId: plugin.id,
  plugin,
  config: {},
  secretsEnv: { token: 'FAKE_REPO_TOKEN' },
});

describeWithDb('source collection', () => {
  it('stores signals once, through the safety wrapper, and records collect costs', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const { plugin } = leakyPlugin();
    const run = () =>
      collectSources({
        db,
        policy,
        brandId,
        sources: [configured(plugin)],
        lookbackDays: 8,
        env: { FAKE_REPO_TOKEN: SECRET },
        now: NOW,
      });

    const [first] = await run();
    expect(first).toMatchObject({ status: 'succeeded', signalsCreated: 2, signalsExisting: 0 });
    expect(first?.warnings.map((w) => w.code)).toContain('redacted');

    const [again] = await run();
    expect(again).toMatchObject({ status: 'succeeded', signalsCreated: 0, signalsExisting: 2 });

    const signals = await db.selectFrom('signals').selectAll().orderBy('external_key').execute();
    expect(signals.map((s) => s.external_key)).toEqual([
      'fake-repo:pr:58',
      'fake-repo:release:2.0',
    ]);
    const stored = JSON.stringify(signals);
    expect(stored).not.toContain('ana@example.com');
    expect(stored).not.toContain(SECRET);
    expect(signals[1]?.payload).toMatchObject({ kind: 'event', version: '2.0' });

    const costs = await db.selectFrom('cost_entries').selectAll().execute();
    expect(costs.map((c) => [c.step, c.provider, Number(c.cost)])).toEqual([
      ['collect', 'fake-repo', 0.002],
      ['collect', 'fake-repo', 0.002],
    ]);
    const open = await db
      .selectFrom('budget_reservations')
      .selectAll()
      .where('settled_at', 'is', null)
      .where('released_at', 'is', null)
      .execute();
    expect(open).toEqual([]);
    const runs = await db.selectFrom('source_runs').selectAll().execute();
    expect(runs.map((r) => r.status)).toEqual(['succeeded', 'succeeded']);
  });

  it('records a failure for a missing secret or a bad entry, and goes on', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const { plugin, calls } = leakyPlugin();
    const results = await collectSources({
      db,
      policy,
      brandId,
      sources: [
        configured(plugin),
        { ...configured(plugin), id: 'broken', problem: 'brands.x.1: unknown plugin "nope"' },
      ],
      lookbackDays: 8,
      env: {},
      now: NOW,
    });
    expect(results.map((r) => [r.sourceId, r.status])).toEqual([
      ['booking-app', 'failed'],
      ['broken', 'failed'],
      [MANUAL_SOURCE_ID, 'skipped'],
    ]);
    expect(results[0]?.error).toMatch(/missing required secret "token"/);
    expect(calls()).toBe(0);
    const runs = await db
      .selectFrom('source_runs')
      .select(['source_id', 'status', 'error'])
      .execute();
    expect(runs).toHaveLength(2);
  });

  it('does not run a source when the collect step is switched off', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    const { plugin, calls } = leakyPlugin();
    const [result] = await collectSources({
      db,
      policy: { ...policy, disabledSteps: ['collect'] },
      brandId,
      sources: [configured(plugin)],
      lookbackDays: 8,
      env: { FAKE_REPO_TOKEN: SECRET },
      now: NOW,
    });
    expect(result).toMatchObject({
      status: 'refused',
      error: expect.stringMatching(/^step_disabled/),
    });
    expect(calls()).toBe(0);
    expect(await db.selectFrom('signals').selectAll().execute()).toEqual([]);
  });

  it('turns pending team notes into signals once', async () => {
    const db = getDb();
    const { id: brandId } = await brand(db);
    await createNote(db, brandId, {
      text: 'We hired a second apprentice. Call 555-201-3344 to say hi.',
      createdBy: 'ana@example.com',
      observedAt: '2026-01-07T15:00:00Z',
      tags: ['team'],
    });
    const run = () =>
      collectSources({ db, policy, brandId, sources: [], lookbackDays: 8, env: {}, now: NOW });

    const [notes] = await run();
    expect(notes).toMatchObject({
      sourceId: MANUAL_SOURCE_ID,
      status: 'succeeded',
      signalsCreated: 1,
    });
    const [signal] = await db.selectFrom('signals').selectAll().execute();
    expect(signal?.source).toBe('manual');
    expect(signal?.summary).toContain('We hired a second apprentice.');
    expect(signal?.summary).not.toContain('555-201-3344');
    const [note] = await listNotes(db, brandId);
    expect(note).toMatchObject({ signalId: signal?.id });
    expect(note?.collectedAt).not.toBeNull();

    const [next] = await run();
    expect(next?.status).toBe('skipped');
    expect(await db.selectFrom('signals').selectAll().execute()).toHaveLength(1);
  });
});

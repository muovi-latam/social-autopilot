import { sql } from 'kysely';
import type { ConnectionsResponse, SetupStatus, SetupStep } from '@social-autopilot/core';
import { addDays, weekStartOf } from '@social-autopilot/core';
import { loadModelsConfig } from '@social-autopilot/llm/node';
import type { Runtime } from '../runtime.js';
import { brandKitDir } from '../runtime.js';
import { kitSource } from '../brand.js';
import { brandKitGaps } from '../brandKits.js';
import { resolveWithExample } from '../config.js';

/**
 * The setup checklist (issue #45): brand, AI (optional), sources, platforms, photos, the first
 * week. The assistant's `setup_status` and the "Set up" page read this. Only names of settings
 * are reported, never their values.
 */

export type SetupRuntime = Pick<
  Runtime,
  'db' | 'config' | 'brand' | 'models' | 'sources' | 'env' | 'keychainKeys'
>;

const DAY_MS = 86_400_000;
const DOCS = 'https://github.com/muovi-latam/social-autopilot#';

/** Every `apiKeyEnv` in the models config, in order, once. */
function keyNames(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const v of value) keyNames(v, out);
  else if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      if (key === 'apiKeyEnv' && typeof v === 'string' && !out.includes(v)) out.push(v);
      else keyNames(v, out);
    }
  }
  return out;
}

const count = (value: unknown) => Number(value ?? 0);

const NO_KIT_YET =
  'no brand kit of your own yet: create one (create_brand_kit, or "Start your brand" on the Set up page), then fill it in';

/** What the brand step says: how to start a kit, what is left to write in it, or what it has. */
function brandDetail(
  isExample: boolean,
  missing: string[],
  kitDir: string,
  kit: SetupRuntime['brand']['kit'],
) {
  if (isExample) {
    return 'Running on the fictional example kit (Acme Plumbing). Start your own: ask your assistant to set up your brand from your website (it creates a blank kit with create_brand_kit and fills it in with you), or press "Start your brand" on the Set up page. The kit is kept in the data folder. To use a folder of your own instead, set BRAND_KIT_DIR to it and restart.';
  }
  if (missing.length > 0) {
    return `Your kit in ${kitDir} is not filled in yet: ${missing.join('; ')}.`;
  }
  return `${kit.audiences.length} audiences, ${kit.templates.length} templates in ${kitDir}.`;
}

export async function setupStatus(
  runtime: SetupRuntime,
  connections: () => Promise<ConnectionsResponse>,
  now: Date = new Date(),
): Promise<SetupStatus> {
  const { db, config, brand, models, env } = runtime;
  const brandId = brand.brand.id;
  const kitDir = brandKitDir(config);
  const source = kitSource(kitDir, config.DATA_DIR);
  const isExample = source === 'example';
  const missing = isExample ? [NO_KIT_YET] : brandKitGaps(brand.kit);

  const steps = (['plan', 'draft', 'check', 'image', 'video', 'voice'] as const).map((step) => {
    const model = models.models[step];
    return {
      step,
      available: Boolean(model),
      provider: model ? model.provider : null,
      model: model ? model.model : null,
      problem: model ? null : (models.problems[step]?.join('; ') ?? 'not configured'),
    };
  });
  let names: string[] = [];
  const modelsFile = resolveWithExample(
    config,
    config.MODELS_CONFIG,
    'models.example.yaml',
    'MODELS_CONFIG',
  );
  if (modelsFile) {
    names = keyNames(await loadModelsConfig(modelsFile.path).catch(() => ({})));
  }
  // Set or not, and where from: the environment (or .env) wins, else the system keychain.
  // Never the value.
  const keys = names.map((name) => {
    const set = Boolean(env[name]?.trim());
    const from = !set ? null : runtime.keychainKeys.includes(name) ? 'keychain' : 'environment';
    return { name, set, from } as const;
  });

  const configured = runtime.sources.brands[brand.brand.slug] ?? [];
  const runs = await db
    .selectFrom('source_runs')
    .select(['source_id', 'status', 'started_at', 'signals_created', 'error'])
    .where('brand_id', '=', brandId)
    .orderBy('started_at', 'desc')
    .limit(200)
    .execute();
  const recent = await db
    .selectFrom('signals')
    .select(sql<string>`count(*)`.as('n'))
    .where('brand_id', '=', brandId)
    .where('created_at', '>=', new Date(now.getTime() - 14 * DAY_MS))
    .executeTakeFirst();
  const media = await db
    .selectFrom('media_items')
    .select([
      sql<string>`count(*)`.as('total'),
      sql<string>`count(*) filter (where kind = 'image' and (not people_visible or consent_recorded_at is not null))`.as(
        'usable',
      ),
    ])
    .where('brand_id', '=', brandId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();

  const view = await connections();
  const thisWeek = weekStartOf(now);
  const weeks = [thisWeek, addDays(thisWeek, 7)];
  const topics = await db
    .selectFrom('topics')
    .select(['status', sql<string>`count(*)`.as('n')])
    .where('brand_id', '=', brandId)
    .where('week_start', 'in', weeks)
    .groupBy('status')
    .execute();
  const posts = await db
    .selectFrom('posts')
    .innerJoin('topics', 'topics.id', 'posts.topic_id')
    .select(sql<string>`count(*)`.as('n'))
    .where('posts.brand_id', '=', brandId)
    .where('topics.week_start', 'in', weeks)
    .executeTakeFirst();
  const byStatus = (status: string) => count(topics.find((t) => t.status === status)?.n);

  const recentSignals = count(recent?.n);
  const usable = count(media?.usable);
  const proposed = byStatus('proposed');
  const approved = byStatus('approved') + byStatus('drafted');
  const postCount = count(posts?.n);
  const workingSources = configured.filter((s) => !s.problem);
  const draftModel = steps.find((s) => s.step === 'draft')?.available ?? false;
  const manual = view.connections.filter((c) => c.mode === 'manual').length;

  const checklist: SetupStep[] = [
    {
      id: 'brand',
      label: 'Brand kit',
      done: missing.length === 0,
      optional: false,
      detail: brandDetail(isExample, missing, kitDir, brand.kit),
      link: `${DOCS}your-brand-kit`,
    },
    {
      id: 'ai',
      label: 'AI keys (optional for now)',
      done: draftModel,
      optional: true,
      detail: draftModel
        ? 'The app can draft by itself too.'
        : `Not needed when your assistant writes the posts. To let the app plan and draft on its own, store ${keys.map((k) => k.name).join(' or ') || 'the keys models.yaml names'} in the keychain (social-autopilot keys set NAME) and restart.`,
      link: `${DOCS}configuration`,
    },
    {
      id: 'sources',
      label: 'Sources',
      done: workingSources.length > 0 || recentSignals > 0,
      optional: false,
      detail:
        workingSources.length > 0 || recentSignals > 0
          ? `${workingSources.length} sources configured, ${recentSignals} signals in the last 14 days.`
          : 'No source yet: add a feed or a repository to sources.yaml, add team notes, or let your assistant add the research it did (news, trends, competitors).',
      link: `${DOCS}the-weekly-loop-so-far`,
    },
    {
      id: 'platforms',
      label: 'Platforms',
      done: true,
      optional: false,
      detail: `${manual} of ${view.connections.length} platforms are posted by hand (the default). Instagram and Facebook can publish through the API once connected.`,
      link: '#/connections',
    },
    {
      id: 'photos',
      label: 'Photos',
      done: usable > 0,
      optional: false,
      detail:
        usable > 0
          ? `${usable} photos can be used in posts.`
          : 'Upload a few of your own photos: posts use them before any AI picture.',
      link: '#/library',
    },
    {
      id: 'first_week',
      label: 'First week',
      done: postCount > 0,
      optional: false,
      detail:
        postCount > 0
          ? `${postCount} posts drafted for this week and next.`
          : proposed + approved > 0
            ? `${proposed} topics waiting for a decision, ${approved} approved: approve topics, then draft them.`
            : 'Plan a week: ask your assistant to plan it, or run the planner on the Topics page.',
      link: postCount > 0 ? '#/drafts' : '#/topics',
    },
  ];
  const next =
    checklist.find((s) => !s.done && !s.optional)?.id ?? checklist.find((s) => !s.done)?.id ?? null;

  return {
    brand: {
      name: brand.brand.name,
      slug: brand.brand.slug,
      kitDir,
      isExample,
      source,
      missing,
      audiences: brand.kit.audiences.length,
      templates: brand.kit.templates.length,
    },
    ai: { steps, keys },
    sources: {
      configured: configured.map((s) => {
        const run = runs.find((r) => r.source_id === s.id);
        return {
          id: s.id,
          plugin: s.pluginId,
          problem: s.problem ?? null,
          lastRun: run
            ? {
                status: run.status,
                at: run.started_at.toISOString(),
                signalsCreated: run.signals_created,
                error: run.error,
              }
            : null,
        };
      }),
      problems: runtime.sources.problems,
      recentSignals,
    },
    platforms: {
      publishingEnabled: view.publishingEnabled,
      connections: view.connections.map((c) => ({
        platform: c.platform,
        mode: c.mode,
        apiAvailable: c.apiAvailable,
        health: c.health,
      })),
    },
    photos: { usable, total: count(media?.total) },
    firstWeek: { weekStart: addDays(thisWeek, 7), proposed, approved, posts: postCount },
    steps: checklist,
    next,
  };
}

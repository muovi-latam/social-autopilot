import type { Kysely } from 'kysely';
import { addDays, weekStartOf } from '@social-autopilot/core';
import type { LoadedBrand } from './brand.js';
import { bootstrapBrand } from './brand.js';
import type { BudgetPolicy, Config } from './config.js';
import { budgetPolicyFrom } from './config.js';
import type { Database } from './db/types.js';
import { createStoreBudget } from './llm/budget.js';
import type { StepModelSet } from './llm/models.js';
import { loadStepModels, textModel } from './llm/models.js';
import type { PlanRequest, PlanResult } from './planner/planner.js';
import { runPlanner } from './planner/planner.js';
import type { SourceRunSummary } from './sources/collect.js';
import { collectSources } from './sources/collect.js';
import type { SourcesSetup } from './sources/config.js';
import { loadSourcesSetup } from './sources/config.js';

/**
 * What the server and the worker both start from: the brand (kit + row), the models of each
 * step, the sources and the budget policy. Problems in the models or sources config are logged
 * and fail only the step or source they concern.
 */
export interface Runtime {
  db: Kysely<Database>;
  config: Config;
  policy: BudgetPolicy;
  brand: LoadedBrand;
  models: StepModelSet;
  sources: SourcesSetup;
  /** Runs the planner for the brand. */
  plan(request: PlanRequest): Promise<PlanResult>;
  /** Collects every source of the brand, team notes included. */
  collect(now?: Date): Promise<SourceRunSummary[]>;
  /** The Monday of next week, the week the scheduled planner plans. */
  nextWeekStart(now?: Date): string;
}

export interface RuntimeOptions {
  env?: Record<string, string | undefined>;
  log?: (message: string) => void;
  warn?: (message: string) => void;
  /** Injected in tests so no source touches the network. */
  fetch?: typeof fetch;
}

export async function createRuntime(
  config: Config,
  db: Kysely<Database>,
  options: RuntimeOptions = {},
): Promise<Runtime> {
  const env = options.env ?? process.env;
  const log = options.log ?? ((m: string) => console.log(m));
  const warn = options.warn ?? ((m: string) => console.warn(`warning: ${m}`));
  const policy = budgetPolicyFrom(config);

  const brand = await bootstrapBrand(db, config, warn);
  const budget = createStoreBudget(db, policy, brand.brand.id);
  const models = await loadStepModels(config, { budget, env, warn });
  const sources = await loadSourcesSetup(config, warn);
  const brandSources = sources.brands[brand.brand.slug] ?? [];
  for (const slug of Object.keys(sources.brands)) {
    if (slug !== brand.brand.slug) {
      warn(
        `sources config: brand "${slug}" is not the loaded brand "${brand.brand.slug}"; ignored`,
      );
    }
  }
  log(
    `brand ${brand.brand.slug} (${brand.brand.id}); models: ${models.source ?? 'none'}; ` +
      `sources: ${brandSources.length} configured`,
  );

  return {
    db,
    config,
    policy,
    brand,
    models,
    sources,
    plan: (request) =>
      runPlanner(
        {
          db,
          brand: { id: brand.brand.id, name: brand.brand.name },
          kit: brand.kit,
          model: () => textModel(models, 'plan'),
          log,
        },
        request,
      ),
    collect: (now) =>
      collectSources({
        db,
        policy,
        brandId: brand.brand.id,
        sources: brandSources,
        lookbackDays: sources.lookbackDays,
        env,
        ...(now ? { now } : {}),
        ...(options.fetch ? { fetch: options.fetch } : {}),
        log,
      }),
    nextWeekStart: (now = new Date()) => addDays(weekStartOf(now), 7),
  };
}

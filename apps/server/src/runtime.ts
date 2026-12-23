import type { Kysely } from 'kysely';
import type { DraftRun, PostDetail, Proposal, ProposalResponse } from '@social-autopilot/core';
import { addDays, weekStartOf } from '@social-autopilot/core';
import type { LoadedBrand } from './brand.js';
import { bootstrapBrand } from './brand.js';
import type { BudgetPolicy, Config } from './config.js';
import { budgetPolicyFrom, isDevelopment } from './config.js';
import { loadLexicons } from './drafts/lexicons.js';
import type { Database } from './db/types.js';
import { createStoreBudget } from './llm/budget.js';
import type { StepModelSet } from './llm/models.js';
import { loadStepModels, mediaGeneration, mediaModel, textModel } from './llm/models.js';
import type {
  DraftTopicRequest,
  DrafterDeps,
  RedraftRequest,
  SwapSlotRequest,
} from './drafts/drafter.js';
import { draftApprovedTopics, draftTopic, redraftPost, swapSlotMedia } from './drafts/drafter.js';
import type { EditRequest, ProposalRequest } from './drafts/editing.js';
import { acceptProposalOf, discardProposalOf, editByHand, proposeEdit } from './drafts/editing.js';
import { reviewPendingVersions } from './reviews/modelReview.js';
import { mediaStoreFromConfig, uploadLimitsFromConfig } from './media/config.js';
import type { MediaLibrary } from './media/library.js';
import { createMediaLibrary } from './media/library.js';
import type { MediaStore } from './media/store.js';
import type { Connections } from './publishing/connections.js';
import { createConnections } from './publishing/connections.js';
import { createGraphClient } from './publishing/meta/graph.js';
import type { Publisher } from './publishing/publisher.js';
import { createPublisher } from './publishing/publisher.js';
import { redactingLog } from './publishing/redact.js';
import type { SignedFile } from './publishing/setup.js';
import { createSignedMediaOpener, publishingSetupFromConfig } from './publishing/setup.js';
import type { Renderer } from './renders/renderer.js';
import { createRenderer } from './renders/renderer.js';
import type { PlatformLimits } from './drafts/platformLimits.js';
import { PLATFORMS_FILE, loadPlatformLimits } from './drafts/platformLimits.js';
import type { PlanRequest, PlanResult } from './planner/planner.js';
import type { ManualPosting } from './publishing/manual.js';
import { createManualPosting } from './publishing/manual.js';
import {
  createPgPublicationStore,
  createPgReminderStore,
} from './publishing/pgPublicationStore.js';
import type { ReminderStore } from './publishing/publicationStore.js';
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
  /** Drafts the platforms of an approved topic that have no post yet. */
  draft(request: DraftTopicRequest): Promise<DraftRun>;
  /** A new version of a post from a person's instruction. */
  redraft(request: RedraftRequest): Promise<{ run: DraftRun; post: PostDetail | null }>;
  /** The worker's sweep: drafts approved topics of this week on that were never tried. */
  draftApproved(now?: Date): Promise<DraftRun[]>;
  /** The brand's photos and clips (issue #27). */
  media: MediaLibrary;
  /** Puts a library item in one media slot of a post: a new version, no model call. */
  swapSlot(request: SwapSlotRequest): Promise<PostDetail>;
  /** Renders post versions into images, carousel slides and videos (issue #9). */
  renderer: Renderer;
  /** A person's edit as a new version (issue #11): checks rerun, render queued, no model. */
  edit(request: EditRequest): Promise<PostDetail>;
  /** The `draft` model's proposal from a plain-language instruction; the post does not change. */
  propose(request: ProposalRequest): Promise<ProposalResponse>;
  /** Accepts a proposal: a new version; refused when it is stale. */
  acceptProposal(request: {
    proposalId: string;
    by: string;
  }): Promise<{ proposal: Proposal; post: PostDetail }>;
  /** Discards a proposal: nothing else changes. */
  discardProposal(request: { proposalId: string; by: string }): Promise<Proposal>;
  /** The worker's sweep: the `check` model scores new draft versions (issue #10). */
  reviewPending(): Promise<number>;
  /** Platform connections and their tokens (issue #23). */
  connections: Connections;
  /** Publishes due posts in API mode (issue #12). */
  publisher: Publisher;
  /** A rendered file behind a signed URL, for the platforms to fetch. */
  openSigned(input: {
    fileId: string;
    ext: string;
    postId: string;
    exp: string;
    sig: string;
  }): Promise<SignedFile | null>;
  /** skills/_lib/platforms.json as loaded at start, or null when it could not be read. */
  platformLimits(): PlatformLimits | null;
  /** Posting by hand (issue #13): the queue, mark as posted, undo, not posted. */
  posting: ManualPosting;
  /** Which reminders of posts to be posted by hand went out. */
  reminders: ReminderStore;
}

export interface RuntimeOptions {
  env?: Record<string, string | undefined>;
  log?: (message: string) => void;
  warn?: (message: string) => void;
  /** Injected in tests so no source touches the network. */
  fetch?: typeof fetch;
  /** The platform limits file; skills/_lib/platforms.json by default. */
  platformsFile?: string;
  /** The quality lexicons; skills/_lib/slop.json and hooks.json by default (tests). */
  lexiconFiles?: { slop?: string; hooks?: string };
  /** The media store; built from MEDIA_STORE and its settings by default. */
  mediaStore?: MediaStore;
  /** Replaces the ffmpeg call of video renders (tests). */
  runFfmpeg?: (args: readonly string[]) => Promise<void>;
  /** Replaces the network for Graph API calls (tests). */
  graphFetch?: typeof fetch;
  /** Replaces waiting between status checks of a video being processed (tests). */
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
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
  const budget = createStoreBudget(db, policy, brand.brand.id, { warn });
  const models = await loadStepModels(config, { budget, env, warn });
  const sources = await loadSourcesSetup(config, warn);
  const brandSources = sources.brands[brand.brand.slug] ?? [];
  // Read once at start; a broken file fails only drafting, with the problem as the reason.
  let limits: PlatformLimits | null = null;
  let limitsProblem = '';
  try {
    limits = await loadPlatformLimits(options.platformsFile ?? PLATFORMS_FILE);
  } catch (error) {
    limitsProblem = error instanceof Error ? error.message : String(error);
    warn(`drafting unavailable: ${limitsProblem}`);
  }
  // The quality checks' lexicons: a deployment without them would only say so per post, as a
  // note nobody reads. In production that stops the start; in development it is a warning.
  try {
    loadLexicons(options.lexiconFiles);
  } catch (error) {
    const problem = `quality lexicons unavailable: ${error instanceof Error ? error.message : String(error)}`;
    if (!isDevelopment(config)) throw new Error(problem, { cause: error });
    warn(problem);
  }
  const drafter: DrafterDeps = {
    db,
    brand: { id: brand.brand.id, name: brand.brand.name },
    kit: brand.kit,
    limits: () => {
      if (!limits) throw new Error(limitsProblem);
      return limits;
    },
    model: () => textModel(models, 'draft'),
    generation: mediaGeneration(models),
    mediaReuseDays: config.MEDIA_REUSE_DAYS,
    log,
  };
  const mediaStore = options.mediaStore ?? mediaStoreFromConfig(config, env, warn);
  const media = createMediaLibrary({
    db,
    store: mediaStore,
    limits: uploadLimitsFromConfig(config),
  });
  const renderer = createRenderer({
    db,
    brand: { id: brand.brand.id },
    kit: brand.kit,
    models: {
      image: () => mediaModel(models, 'image'),
      video: () => mediaModel(models, 'video'),
      voice: () => mediaModel(models, 'voice'),
    },
    media,
    store: mediaStore,
    voiceId: config.RENDER_VOICE_ID ?? null,
    log,
    ...(options.runFfmpeg ? { runFfmpeg: options.runFfmpeg } : {}),
  });
  const publishingSetup = publishingSetupFromConfig(config);
  const graph = createGraphClient({
    version: config.META_GRAPH_VERSION,
    ...(options.graphFetch ? { fetch: options.graphFetch } : {}),
  });
  const publishLog = redactingLog(log);
  const connections = createConnections({
    db,
    brandId: brand.brand.id,
    setup: publishingSetup,
    graph,
    publishingEnabled: config.PUBLISHING_ENABLED,
    disabledPlatforms: config.PUBLISHING_DISABLED_PLATFORMS,
    log: publishLog,
    ...(options.now ? { now: options.now } : {}),
  });
  const publisher = createPublisher({
    db,
    brandId: brand.brand.id,
    enabled: config.PUBLISHING_ENABLED,
    disabledPlatforms: config.PUBLISHING_DISABLED_PLATFORMS,
    setupMissing: publishingSetup.missing,
    maxAttempts: config.PUBLISH_MAX_ATTEMPTS,
    retryBaseSeconds: config.PUBLISH_RETRY_BASE_SECONDS,
    connections,
    graph,
    media: publishingSetup.media,
    log: publishLog,
    ...(options.now ? { now: options.now } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
  });
  const openSigned = createSignedMediaOpener({
    db,
    store: mediaStore,
    media: publishingSetup.media,
    log: publishLog,
  });
  if (!config.PUBLISHING_ENABLED) {
    log('publishing: PUBLISHING_ENABLED is off; nothing is published through platform APIs');
  } else if (publishingSetup.missing.length > 0) {
    warn(
      `publishing: the API mode is off until these are set: ${publishingSetup.missing.join(', ')}`,
    );
  }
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
    platformLimits: () => limits,
    posting: createManualPosting({ store: createPgPublicationStore(db) }),
    reminders: createPgReminderStore(db),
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
    draft: (request) => draftTopic(drafter, request),
    redraft: (request) => redraftPost(drafter, request),
    draftApproved: (now = new Date()) => draftApprovedTopics(drafter, weekStartOf(now)),
    media,
    swapSlot: (request) => swapSlotMedia(drafter, request),
    renderer,
    edit: (request) => editByHand(drafter, request),
    propose: (request) => proposeEdit(drafter, request),
    acceptProposal: (request) => acceptProposalOf(drafter, request),
    discardProposal: (request) => discardProposalOf(drafter, request),
    reviewPending: () =>
      reviewPendingVersions({
        db,
        brand: { id: brand.brand.id, name: brand.brand.name },
        kit: brand.kit,
        model: () => textModel(models, 'check'),
        drafterProvider: () => models.models.draft?.provider ?? null,
        log,
      }),
    connections,
    publisher,
    openSigned,
  };
}

import type { Kysely } from 'kysely';
import type { DraftRun, PostDetail, Proposal, ProposalResponse } from '@social-autopilot/core';
import { addDays, weekStartOf } from '@social-autopilot/core';
import type { LoadedBrand } from './brand.js';
import { EXAMPLE_KIT_DIR, bootstrapBrand } from './brand.js';
import type { BudgetPolicy, Config } from './config.js';
import { budgetPolicyFrom, isDevelopment, resolveConfigPath } from './config.js';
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
import type { SecretStore, UnavailableStore } from './secrets/store.js';
import { createGraphClient } from './publishing/meta/graph.js';
import type { Publisher } from './publishing/publisher.js';
import { createPublisher } from './publishing/publisher.js';
import { redactingLog } from './publishing/redact.js';
import type { SignedFile } from './publishing/setup.js';
import {
  adoptKeychainMetaApp,
  adoptKeychainOwnApps,
  createRenderFileReader,
  createSignedMediaOpener,
  publishingSetupFromConfig,
} from './publishing/setup.js';
import { createAppHttp } from './publishing/apps/http.js';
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
import type { AssistantProposal } from './planner/assistantPlan.js';
import { planBrief, proposeAssistantTopics } from './planner/assistantPlan.js';
import type { AssistantDraftRequest, AssistantReviseRequest } from './drafts/assistantDraft.js';
import { reviseAssistantDraft, submitAssistantDraft } from './drafts/assistantDraft.js';
import type { ResearchItem, SignalInput, SourceWarning } from '@social-autopilot/sources';
import type { ResearchStored, SourceRunSummary } from './sources/collect.js';
import { collectSources, previewSource, storeResearch } from './sources/collect.js';
import type { ConfiguredSource, SourcesSetup } from './sources/config.js';
import { loadSourcesSetup } from './sources/config.js';
import { loadBrandKit } from '@social-autopilot/core/node';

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

  // --- The company's own assistant (issue #45): no model is called by any of these. ---

  /** The settings the runtime was started with (key names are read from it, never values). */
  env: Record<string, string | undefined>;
  /** The names in `env` whose value came from the system keychain (never the values). */
  keychainKeys: readonly string[];
  /** What the planner would read for a week, for the assistant to propose topics from. */
  planBrief(weekStart: string): ReturnType<typeof planBrief>;
  /** Stores the assistant's topics through the planner's own schema and review. */
  proposeTopics(request: AssistantProposal): Promise<PlanResult>;
  /** The first version of a post, written by the assistant: same checks, render and review. */
  submitDraft(request: AssistantDraftRequest): Promise<PostDetail>;
  /** A new version from the assistant's revised text: same pipeline. */
  reviseDraft(request: AssistantReviseRequest): Promise<PostDetail>;
  /** Research the assistant did itself, through the sources' safety layer. */
  storeResearch(items: readonly ResearchItem[]): Promise<ResearchStored>;
  /** What a source would read now, without storing anything. */
  previewSource(
    source: ConfiguredSource,
  ): Promise<{ signals: SignalInput[]; warnings: SourceWarning[]; error: string | null }>;
  /** Reads sources.yaml again (after the assistant added a source). */
  reloadSources(): Promise<SourcesSetup>;
  /** Reads the brand kit again (after the assistant changed it); the kit object is updated in place. */
  reloadBrandKit(): Promise<void>;
  /**
   * The data folder's active brand changed (a new kit, a switch): says when the app runs on it.
   * `restarting`: the local app starts again on it now; `next_call`: the MCP server opens it at
   * its next call; `restart_required`: once the app is restarted.
   */
  brandChanged(): BrandChange;
}

export type BrandChange = 'restarting' | 'next_call' | 'restart_required';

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
  /** Replaces the network for Graph API calls and the own YouTube, LinkedIn and X apps (tests). */
  graphFetch?: typeof fetch;
  /** Replaces waiting between status checks of a video being processed (tests). */
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  /** The names in `env` whose value came from the system keychain (secrets/load.ts). */
  keychainKeys?: readonly string[];
  /** What to do when the active brand changes (Runtime.brandChanged); nothing by default. */
  onBrandChange?: () => BrandChange;
  /**
   * Where the Connections page saves the company's own Meta app (issue #46): the keychain of
   * the local app. Without it the Meta app comes from the environment only.
   */
  secrets?: SecretStore | UnavailableStore | null;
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
  let sources = await loadSourcesSetup(config, warn);
  const brandSources = () => sources.brands[brand.brand.slug] ?? [];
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
  const publishingSetup = publishingSetupFromConfig(
    config,
    options.keychainKeys ? { keychainKeys: options.keychainKeys } : {},
  );
  await adoptKeychainMetaApp(publishingSetup, options.secrets);
  await adoptKeychainOwnApps(publishingSetup, options.secrets);
  // The own YouTube, LinkedIn and X apps share the test's fake network with Meta.
  const appHttp = createAppHttp(options.graphFetch ? { fetch: options.graphFetch } : {});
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
    secrets: options.secrets ?? null,
    publishingEnabled: config.PUBLISHING_ENABLED,
    disabledPlatforms: config.PUBLISHING_DISABLED_PLATFORMS,
    http: appHttp,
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
    http: appHttp,
    readFile: createRenderFileReader({ db, store: mediaStore }),
    youtube: {
      privacyStatus: config.YOUTUBE_PRIVACY_STATUS,
      madeForKids: config.YOUTUBE_MADE_FOR_KIDS ?? null,
    },
    linkedinVersion: config.LINKEDIN_API_VERSION,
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
      `sources: ${brandSources().length} configured`,
  );

  const runtime: Runtime = {
    platformLimits: () => limits,
    posting: createManualPosting({ store: createPgPublicationStore(db) }),
    reminders: createPgReminderStore(db),
    db,
    config,
    policy,
    brand,
    models,
    get sources() {
      return sources;
    },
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
        sources: brandSources(),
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
    env,
    keychainKeys: [...(options.keychainKeys ?? [])],
    planBrief: (weekStart) =>
      planBrief(
        { db, brand: { id: brand.brand.id, name: brand.brand.name }, kit: brand.kit },
        weekStart,
      ),
    proposeTopics: (request) =>
      proposeAssistantTopics(
        { db, brand: { id: brand.brand.id, name: brand.brand.name }, kit: brand.kit, log },
        request,
      ),
    submitDraft: (request) => submitAssistantDraft(drafter, request),
    reviseDraft: (request) => reviseAssistantDraft(drafter, request),
    storeResearch: (items) => storeResearch({ db, policy, brandId: brand.brand.id, log }, items),
    previewSource: (source) =>
      previewSource(source, {
        lookbackDays: sources.lookbackDays,
        env,
        ...(options.fetch ? { fetch: options.fetch } : {}),
      }),
    async reloadSources() {
      sources = await loadSourcesSetup(config, warn);
      return sources;
    },
    async reloadBrandKit() {
      const kit = await loadBrandKit(brandKitDir(config));
      // In place: the drafter, the planner, the renderer and the routes hold this object.
      Object.assign(brand.kit, kit);
    },
    brandChanged: () => options.onBrandChange?.() ?? 'restart_required',
  };
  return runtime;
}

/**
 * The brand kit folder this runtime loads: BRAND_KIT_DIR (which the local app sets to the data
 * folder's active kit when the environment does not), else the example in development.
 */
export function brandKitDir(config: Pick<Config, 'BRAND_KIT_DIR'>): string {
  return resolveConfigPath(config.BRAND_KIT_DIR ?? EXAMPLE_KIT_DIR);
}

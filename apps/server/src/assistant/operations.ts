import { ZodError } from 'zod';
import type { ConnectionsResponse, PostDetail } from '@social-autopilot/core';
import { MUSIC_LIBRARY_NOTE, calendarQuerySchema, isWeekStart } from '@social-autopilot/core';
import { BrandKitError } from '@social-autopilot/core/node';
import type { Runtime } from '../runtime.js';
import { brandKitDir } from '../runtime.js';
import { isExampleKit, kitSource, startOwnBrandKit } from '../brand.js';
import { brandKitGaps } from '../brandKits.js';
import { parseSourcesFile } from '../sources/config.js';
import {
  StoreError,
  createApprovalLink,
  createNote,
  getPost,
  getSignals,
  latestDraftRuns,
  listCalendar,
  listNotes,
  listPlanRuns,
  listPostsForTopics,
  listTopics,
  notFound,
} from '../store/index.js';
import { DEFAULT_APPROVAL_LINK_MINUTES } from '../store/approvalLinks.js';
import { readBrandKitFiles, writeBrandKitFile } from './brandKitFiles.js';
import { setupStatus } from './setup.js';
import { addSourceToFile } from './sourcesFile.js';
import type { ToolInput, ToolName } from './tools.js';
import { TOOLS } from './tools.js';

/**
 * What each assistant tool does (issue #45), on the runtime of the process that holds the
 * database: the MCP server's own (when the app is not running) or the local app's (through
 * `/assistant/tools/:name`). One implementation for both.
 *
 * The runtime is narrowed to what these tools need: nothing that publishes or posts by hand,
 * no connection changes (only the read-only view), and the store functions imported here are
 * reads and the assistant's own writes. A test reads this folder to keep it so.
 */

export type AssistantRuntime = Pick<
  Runtime,
  | 'db'
  | 'config'
  | 'brand'
  | 'models'
  | 'sources'
  | 'env'
  | 'keychainKeys'
  | 'nextWeekStart'
  | 'planBrief'
  | 'proposeTopics'
  | 'submitDraft'
  | 'reviseDraft'
  | 'storeResearch'
  | 'previewSource'
  | 'reloadSources'
  | 'reloadBrandKit'
  | 'brandChanged'
> & {
  /** The Connections page's view: modes and health, never a token. */
  connectionsView(): Promise<ConnectionsResponse>;
};

/** The narrowed view of a full runtime the assistant's tools get. */
export function assistantRuntime(runtime: Runtime): AssistantRuntime {
  return {
    get db() {
      return runtime.db;
    },
    config: runtime.config,
    brand: runtime.brand,
    models: runtime.models,
    get sources() {
      return runtime.sources;
    },
    env: runtime.env,
    keychainKeys: runtime.keychainKeys,
    nextWeekStart: (now) => runtime.nextWeekStart(now),
    planBrief: (weekStart) => runtime.planBrief(weekStart),
    proposeTopics: (request) => runtime.proposeTopics(request),
    submitDraft: (request) => runtime.submitDraft(request),
    reviseDraft: (request) => runtime.reviseDraft(request),
    storeResearch: (items) => runtime.storeResearch(items),
    previewSource: (source) => runtime.previewSource(source),
    reloadSources: () => runtime.reloadSources(),
    reloadBrandKit: () => runtime.reloadBrandKit(),
    brandChanged: () => runtime.brandChanged(),
    connectionsView: () => runtime.connections.view(),
  };
}

/** A tool's result: data for the assistant, or an error it can act on. */
export type ToolResult =
  | { ok: true; data: unknown }
  | { ok: false; error: { code: string; message: string; issues?: unknown[] } };

const DAY_MS = 86_400_000;

function weekOf(runtime: AssistantRuntime, weekStart: string | undefined): string {
  if (weekStart === undefined) return runtime.nextWeekStart();
  if (!isWeekStart(weekStart)) throw new StoreError('invalid', 'weekStart must be a Monday');
  return weekStart;
}

/** A post as the assistant reads it: the latest version in full, the rest counted. */
export function postView(post: PostDetail, appUrl: string) {
  const latest = post.versions.at(-1) ?? null;
  const render = latest ? (post.renders.find((r) => r.postVersionId === latest.id) ?? null) : null;
  const review = latest?.review ?? null;
  const isVideo = post.format === 'video';
  return {
    id: post.id,
    topicId: post.topicId,
    platform: post.platform,
    format: post.format,
    status: post.status,
    publishMode: post.publishMode,
    scheduledAt: post.scheduledAt,
    versions: post.versions.length,
    latestVersion: latest && {
      id: latest.id,
      number: latest.versionNumber,
      createdBy: latest.createdBy,
      instruction: latest.instruction,
      approved: latest.approvals.some((a) => a.decision === 'approved'),
      content: latest.content,
      ...(isVideo && latest.content.music ? { musicNote: MUSIC_LIBRARY_NOTE } : {}),
    },
    review: review && {
      qualityScore: review.qualityScore,
      blocksApproval: review.blocking.length > 0,
      checks: review.checks.map((c) => ({
        id: c.id,
        code: c.code,
        severity: c.severity,
        where: c.location,
        message: c.message,
        ...(c.match ? { match: c.match } : {}),
        blocking: c.blocking,
        ...(c.acknowledgeable ? { personChecks: true } : {}),
      })),
      modelReview: review.modelReview,
    },
    render: render && {
      status: render.status,
      reason: render.reason,
      files: render.files.length,
      checks: render.checks,
    },
    dashboard: `${appUrl}/#/calendar`,
  };
}

const summary = (post: PostDetail) => {
  const latest = post.versions.at(-1);
  return {
    id: post.id,
    platform: post.platform,
    format: post.format,
    status: post.status,
    latestVersion: latest
      ? { id: latest.id, number: latest.versionNumber, createdBy: latest.createdBy }
      : null,
    qualityScore: latest?.review?.qualityScore ?? null,
    blocking: latest?.review?.blocking.length ?? 0,
  };
};

export function createAssistantOps(runtime: AssistantRuntime) {
  const { db } = runtime;
  const brandId = () => runtime.brand.brand.id;
  const app = () => runtime.config.APP_URL.replace(/\/+$/, '');
  const kitDir = () => brandKitDir(runtime.config);
  const ttlMinutes = () => {
    const raw = Number(runtime.env.REVIEW_LINK_TTL_MINUTES ?? '');
    return Number.isInteger(raw) && raw >= 1 && raw <= 10_080 ? raw : DEFAULT_APPROVAL_LINK_MINUTES;
  };
  const postsOfWeek = async (weekStart: string) => {
    const topics = await listTopics(db, brandId(), weekStart);
    const posts = await listPostsForTopics(
      db,
      topics.map((t) => t.id),
    );
    return { topics, posts };
  };
  const requirePost = async (postId: string) => {
    const post = await getPost(db, postId);
    if (!post || post.brandId !== brandId()) throw notFound('post', postId);
    return post;
  };
  const sourcesView = () => {
    const sources = runtime.sources;
    return {
      file: sources.path,
      fileProblems: sources.problems,
      cron: sources.cron,
      lookbackDays: sources.lookbackDays,
      sources: (sources.brands[runtime.brand.brand.slug] ?? []).map((s) => ({
        id: s.id,
        plugin: s.pluginId,
        config: s.config,
        secretsEnv: s.secretsEnv,
        problem: s.problem ?? null,
      })),
    };
  };

  const handlers: { [N in ToolName]: (input: ToolInput<N>) => Promise<unknown> } = {
    setup_status: () => setupStatus(runtime, runtime.connectionsView),

    async get_brand_kit() {
      const dir = kitDir();
      const files = await readBrandKitFiles(dir);
      const { kit } = runtime.brand;
      const source = kitSource(dir, runtime.config.DATA_DIR);
      return {
        dir: files.dir,
        isExample: source === 'example',
        source,
        missing: source === 'example' ? [] : brandKitGaps(kit),
        files: {
          'voice.md': files.voice,
          'rules.yaml': files.rules,
          'audiences.yaml': files.audiences,
          ...Object.fromEntries(
            Object.entries(files.templates).map(([id, text]) => [`templates/${id}.json`, text]),
          ),
        },
        audiences: kit.audiences,
        rules: kit.rules,
        templates: kit.templates.map((t) => ({
          id: t.id,
          format: t.format,
          platforms: Object.keys(t.sizes),
          textSlots: t.text_slots,
          slides: t.slides ?? null,
        })),
      };
    },

    async create_brand_kit(input) {
      return {
        ...(await startOwnBrandKit(runtime, input)),
        next: "It is blank: read the brand's website, ask the person what you cannot find, then write voice.md, audiences.yaml and rules.yaml with update_brand_kit. setup_status lists what is still missing.",
      };
    },

    async update_brand_kit({ file, content }) {
      const dir = kitDir();
      if (isExampleKit(dir)) {
        throw new StoreError(
          'conflict',
          'the app runs on the committed example kit, which is never changed: start a kit of your own with create_brand_kit (blank, in the data folder), then change it',
        );
      }
      const written = await writeBrandKitFile(dir, file, content);
      if (!written.ok) {
        throw new StoreError('invalid', `the brand kit would not load; nothing was written`, {
          issues: written.issues,
        });
      }
      await runtime.reloadBrandKit();
      return { written: file, dir, missing: brandKitGaps(runtime.brand.kit) };
    },

    async list_sources() {
      return {
        ...sourcesView(),
        plugins: ['rss', 'github'],
        notes: (await listNotes(db, brandId(), 10)).map((n) => ({
          id: n.id,
          text: n.text,
          observedAt: n.observedAt,
          collected: n.signalId !== null,
        })),
      };
    },

    async add_source(input) {
      const { path, created } = await addSourceToFile(
        runtime.config,
        runtime.brand.brand.slug,
        input,
      );
      await runtime.reloadSources();
      return { ...sourcesView(), added: input.id, file: path, createdFile: created };
    },

    async test_source(input) {
      let source;
      if (input.sourceId) {
        source = (runtime.sources.brands[runtime.brand.brand.slug] ?? []).find(
          (s) => s.id === input.sourceId,
        );
        if (!source) throw notFound('source', input.sourceId);
      } else if (input.plugin && input.config) {
        const parsed = parseSourcesFile({
          brands: {
            x: [
              {
                id: 'test',
                plugin: input.plugin,
                config: input.config,
                secretsEnv: input.secretsEnv ?? {},
              },
            ],
          },
        });
        source = parsed.brands.x?.[0];
        if (parsed.problems.length > 0 || !source) {
          throw new StoreError('invalid', parsed.problems.join('; ') || 'invalid source');
        }
      } else {
        throw new StoreError('invalid', 'give sourceId, or plugin and config');
      }
      const preview = await runtime.previewSource(source);
      return {
        source: source.id,
        error: preview.error,
        warnings: preview.warnings,
        items: preview.signals.map((s) => ({
          summary: s.summary,
          url: s.sourceUrl ?? null,
          observedAt: s.observedAt,
        })),
        stored: false,
      };
    },

    async add_note(input) {
      const note = await createNote(db, brandId(), {
        text: input.text,
        ...(input.observedAt ? { observedAt: input.observedAt } : {}),
        ...(input.kind ? { kind: input.kind } : {}),
        ...(input.url ? { url: input.url } : {}),
        ...(input.tags ? { tags: input.tags } : {}),
        createdBy: input.createdBy?.trim() || 'assistant',
      });
      return { note, becomesSignal: 'at the next collection (daily, or POST /sources/run)' };
    },

    async add_signals({ items }) {
      const stored = await runtime.storeResearch(items);
      return {
        status: stored.summary.status,
        created: stored.summary.signalsCreated,
        existing: stored.summary.signalsExisting,
        warnings: stored.summary.warnings,
        error: stored.summary.error,
        signals: stored.signals,
      };
    },

    plan_week: ({ weekStart }) => runtime.planBrief(weekOf(runtime, weekStart)),

    async propose_topics({ weekStart, force, topics }) {
      const week = weekOf(runtime, weekStart);
      const { run, topics: stored } = await runtime.proposeTopics({
        weekStart: week,
        force: force ?? false,
        topics,
      });
      return {
        run: {
          status: run.status,
          reason: run.reason,
          topicsCreated: run.topicsCreated,
          topicsReplaced: run.topicsReplaced,
          rejectedTopics: run.rejectedTopics,
        },
        topics: stored.map((t) => ({
          id: t.id,
          title: t.title,
          format: t.format,
          plannedFor: t.plannedFor,
          signalIds: t.signalIds,
          flags: (t.payload as { flags?: unknown }).flags ?? [],
        })),
        next: `A person approves or rejects each topic on the Topics page: ${app()}/#/topics`,
      };
    },

    async get_week({ weekStart }) {
      const week = weekOf(runtime, weekStart);
      const { topics, posts } = await postsOfWeek(week);
      const [latestRun] = await listPlanRuns(db, brandId(), week, 1);
      const signals = await getSignals(
        db,
        brandId(),
        topics.flatMap((t) => t.signalIds),
      );
      return {
        weekStart: week,
        topics: topics.map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          format: t.format,
          audience: t.audience,
          plannedFor: t.plannedFor,
          payload: t.payload,
          decisionNote: t.decisionNote,
          signalIds: t.signalIds,
          posts: posts.filter((p) => p.topicId === t.id).map(summary),
        })),
        signals: signals.map((s) => ({
          id: s.id,
          source: s.source,
          summary: s.summary,
          url: s.sourceUrl,
          observedAt: s.observedAt,
        })),
        latestRun: latestRun
          ? { status: latestRun.status, reason: latestRun.reason, model: latestRun.model }
          : null,
      };
    },

    async list_drafts({ weekStart }) {
      const week = weekOf(runtime, weekStart);
      const { topics, posts } = await postsOfWeek(week);
      const drafted = topics.filter((t) => t.status === 'approved' || t.status === 'drafted');
      const runs = await latestDraftRuns(
        db,
        drafted.map((t) => t.id),
      );
      return {
        weekStart: week,
        topics: drafted.map((t) => {
          const run = runs.get(t.id);
          return {
            id: t.id,
            title: t.title,
            format: t.format,
            plannedFor: t.plannedFor,
            platforms: (t.payload as { platforms?: unknown }).platforms ?? [],
            posts: posts.filter((p) => p.topicId === t.id).map(summary),
            latestRun: run ? { status: run.status, reason: run.reason, model: run.model } : null,
          };
        }),
      };
    },

    get_post: async ({ postId }) => postView(await requirePost(postId), app()),

    async submit_draft({ topicId, platform, draft }) {
      const post = await runtime.submitDraft({ topicId, platform, draft });
      return postView(post, app());
    },

    async revise_post({ postId, baseVersionId, note, draft }) {
      const post = await runtime.reviseDraft({ postId, baseVersionId, note, draft });
      return postView(post, app());
    },

    async get_calendar({ from, to, platform }) {
      const start = from ?? new Date().toISOString();
      const end = to ?? new Date(Date.parse(start) + 14 * DAY_MS).toISOString();
      const query = calendarQuerySchema.parse({
        from: start,
        to: end,
        ...(platform ? { platform } : {}),
      });
      const entries = await listCalendar(db, {
        brandId: brandId(),
        from: query.from,
        to: query.to,
        platform: query.platform,
        timeZone: runtime.config.PLAN_TIMEZONE,
      });
      return { from: query.from, to: query.to, timeZone: runtime.config.PLAN_TIMEZONE, entries };
    },

    async request_approval({ postId }) {
      await requirePost(postId);
      const link = await createApprovalLink(db, {
        brandId: brandId(),
        postId,
        createdBy: 'assistant',
        ttlMinutes: ttlMinutes(),
      });
      return {
        url: `${app()}/#/approve?token=${link.token}`,
        postId: link.postId,
        versionId: link.postVersionId,
        versionNumber: link.versionNumber,
        expiresAt: link.expiresAt,
        note: 'Give this link to the person who approves posts. It opens the post in the dashboard, which must be running when it is opened (`social-autopilot start`, or the MCP server, which starts it for this link and keeps it while it runs), works once, and only for this version. A new version needs a new link.',
      };
    },
  };

  return handlers;
}

export type AssistantOps = ReturnType<typeof createAssistantOps>;

const isToolName = (name: string): name is ToolName => Object.hasOwn(TOOLS, name);

/** Validates the input with the tool's schema, runs it, and turns refusals into results. */
export async function runTool(
  ops: AssistantOps,
  name: string,
  input: unknown,
): Promise<ToolResult> {
  if (!isToolName(name)) {
    return { ok: false, error: { code: 'not_found', message: `unknown tool ${name}` } };
  }
  try {
    const parsed = TOOLS[name].input.parse(input ?? {});
    const handler = ops[name] as (input: unknown) => Promise<unknown>;
    return { ok: true, data: await handler(parsed) };
  } catch (error) {
    if (error instanceof StoreError) {
      const issues = (error.details as { issues?: unknown[] } | undefined)?.issues;
      return {
        ok: false,
        error: { code: error.code, message: error.message, ...(issues ? { issues } : {}) },
      };
    }
    if (error instanceof ZodError) {
      const issues = error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
      return { ok: false, error: { code: 'invalid', message: issues.join('; '), issues } };
    }
    if (error instanceof BrandKitError) {
      return {
        ok: false,
        error: { code: 'invalid', message: error.message, issues: error.issues },
      };
    }
    const code = (error as { code?: string }).code;
    if (code === '23514' || code === '23001') {
      return { ok: false, error: { code: 'conflict', message: (error as Error).message } };
    }
    throw error;
  }
}

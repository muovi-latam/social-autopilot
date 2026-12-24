import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import type { BrandInfo, Platform, UploadMediaFields } from '@social-autopilot/core';
import {
  addDays,
  plannedTopicPayloadSchema,
  redraftBodySchema,
  topicDecisionBodySchema,
  updateTopicSchema,
} from '@social-autopilot/core';
import type { AppDeps } from './app.js';
import type { BudgetPolicy } from './config.js';
import type { Database } from './db/types.js';
import { topicViolations } from './planner/proposals.js';
import { createVersionSongs } from './publishing/versionSongs.js';
import type { Runtime } from './runtime.js';
import {
  StoreError,
  approveVersion,
  brandExists,
  budgetStatus,
  createNote,
  decideTopic,
  editProposedTopic,
  getSignals,
  getPost,
  getTopic,
  latestDraftRuns,
  listNotes,
  listPostsForTopics,
  listPlanRuns,
  listTopics,
  listCalendar,
  listProposals,
  notFound,
  rejectVersion,
  retryPublication,
  schedulePost,
  unschedulePost,
} from './store/index.js';

const iso = (value: Date | null) => (value ? value.toISOString() : null);

type RuntimeView = Pick<
  Runtime,
  'brand' | 'plan' | 'collect' | 'nextWeekStart' | 'draft' | 'redraft'
> &
  Partial<
    Pick<
      Runtime,
      | 'media'
      | 'swapSlot'
      | 'renderer'
      | 'edit'
      | 'propose'
      | 'acceptProposal'
      | 'discardProposal'
      | 'connections'
      | 'openSigned'
      | 'posting'
      | 'platformLimits'
    >
  >;

export function createRepository(
  db: Kysely<Database>,
  policy: BudgetPolicy,
  runtime: RuntimeView,
  options: { timeZone?: string; secureCookie?: boolean; webPath?: string } = {},
): AppDeps {
  const timeZone = options.timeZone ?? 'UTC';
  const { brand, kit } = runtime.brand;
  const brandInfo: BrandInfo = {
    id: brand.id,
    slug: brand.slug,
    name: brand.name,
    audiences: kit.audiences.map((a) => ({
      id: a.id,
      description: a.description,
      platforms: a.platforms,
    })),
    timezone: timeZone,
  };
  /** The planner, notes and sources run for the brand this deployment loaded. */
  const requireLoadedBrand = (brandId: string) => {
    if (brandId !== brand.id) throw notFound('loaded brand', brandId);
  };

  const {
    media,
    swapSlot,
    renderer,
    edit,
    propose,
    acceptProposal,
    discardProposal,
    connections,
    openSigned,
    posting,
  } = runtime;
  const platformLimits = runtime.platformLimits;
  return {
    ...(connections && openSigned
      ? {
          publishing: {
            connections,
            songs: createVersionSongs({ db, brandId: brand.id, connections }),
            secureCookie: options.secureCookie ?? false,
            webPath: options.webPath ?? '/',
            async listPublications(postId) {
              const post = await getPost(db, postId);
              return post && post.brandId === brand.id ? post.publications : null;
            },
            async retry(postId, by) {
              const post = await getPost(db, postId);
              if (!post || post.brandId !== brand.id) throw notFound('post', postId);
              await retryPublication(db, { postId, by });
            },
            openSigned,
          },
        }
      : {}),
    ...(posting && renderer
      ? {
          posting: {
            brandId: brand.id,
            timeZone,
            posting,
            getPost: (postId: string) => getPost(db, postId),
            limits: () => platformLimits?.() ?? null,
            async openFile(fileId: string) {
              const opened = await renderer.open(fileId);
              return opened ? { body: opened.body, contentType: opened.contentType } : null;
            },
          },
        }
      : {}),
    ...(edit && propose && acceptProposal && discardProposal
      ? {
          calendar: {
            timeZone,
            brandId: brand.id,
            list: (range) => listCalendar(db, range),
            getPost: (postId) => getPost(db, postId),
            async approve(input) {
              await approveVersion(db, input);
            },
            async reject(input) {
              await rejectVersion(db, input);
            },
            schedule: (postId, at) => schedulePost(db, { postId, scheduledAt: at }),
            unschedule: (postId) => unschedulePost(db, postId),
            edit,
            propose,
            listProposals: (postId) => listProposals(db, postId),
            accept: acceptProposal,
            discard: discardProposal,
          },
        }
      : {}),
    ...(renderer
      ? {
          renders: {
            async list(postId) {
              const post = await getPost(db, postId);
              if (!post) return null;
              return {
                renders: post.renders,
                costByVersion: Object.fromEntries(
                  post.versions.map((v) => [v.id, v.renderCostUsd]),
                ),
              };
            },
            queue: (postId, requestedBy) => renderer.queue(postId, requestedBy),
            fileSize: (fileId) => renderer.fileSize(fileId),
            open: (fileId, range) => renderer.open(fileId, range),
          },
        }
      : {}),
    ...(media && swapSlot
      ? {
          media: {
            maxImageBytes: media.limits.maxImageBytes,
            maxVideoBytes: media.limits.maxVideoBytes,
            upload: (brandId, file, fields) => {
              requireLoadedBrand(brandId);
              return media.upload(brandId, file, fields as UploadMediaFields);
            },
            list: (brandId, query) => media.list(brandId, query),
            get: (id) => media.get(id),
            open: (id, which, range) => media.open(id, which, range),
            update: (id, body) => media.update(id, body),
            remove: (id) => media.remove(id),
            swapSlot: (postId, body) => swapSlot({ postId, ...body }),
          },
        }
      : {}),
    brand: brandInfo,
    nextWeekStart: () => runtime.nextWeekStart(),
    async ping() {
      await sql`select 1`.execute(db);
    },
    async listPosts() {
      const rows = await db
        .selectFrom('posts')
        .selectAll()
        .orderBy('scheduled_at', (ob) => ob.asc().nullsLast())
        .orderBy('created_at', 'desc')
        .limit(200)
        .execute();
      return rows.map((row) => ({
        id: row.id,
        brandId: row.brand_id,
        topicId: row.topic_id,
        platform: row.platform,
        format: row.format,
        status: row.status,
        publishMode: row.publish_mode,
        scheduledAt: iso(row.scheduled_at),
        publishedAt: iso(row.published_at),
        createdAt: row.created_at.toISOString(),
      }));
    },
    async getBudget(brandId) {
      if (!(await brandExists(db, brandId))) return null;
      return budgetStatus(db, policy, brandId);
    },
    async listTopics(brandId, weekStart) {
      const topics = await listTopics(db, brandId, weekStart);
      const signals = await getSignals(
        db,
        brandId,
        topics.flatMap((t) => t.signalIds),
      );
      const [latestRun] = await listPlanRuns(db, brandId, weekStart, 1);
      return {
        weekStart,
        topics,
        signals: signals.map((s) => ({
          id: s.id,
          source: s.source,
          summary: s.summary,
          sourceUrl: s.sourceUrl,
          observedAt: s.observedAt,
        })),
        latestRun: latestRun ?? null,
      };
    },
    async decideTopic(topicId, body) {
      const data = topicDecisionBodySchema.parse(body);
      return decideTopic(db, { topicId, ...data });
    },
    async updateTopic(topicId, body) {
      const patch = updateTopicSchema.parse(body);
      const existing = await getTopic(db, topicId);
      if (!existing || existing.brandId !== brand.id) throw notFound('topic', topicId);
      return editProposedTopic(db, topicId, (current) => {
        const payload = plannedTopicPayloadSchema.parse(current.payload);
        if (
          patch.audience !== undefined &&
          patch.audience !== null &&
          !kit.audiences.some((a) => a.id === patch.audience)
        ) {
          throw new StoreError('invalid', `unknown audience "${patch.audience}"`);
        }
        if (
          patch.plannedFor !== undefined &&
          patch.plannedFor !== null &&
          (patch.plannedFor < current.weekStart || patch.plannedFor > addDays(current.weekStart, 6))
        ) {
          throw new StoreError(
            'invalid',
            `plannedFor must be within the week ${current.weekStart} to ${addDays(current.weekStart, 6)}`,
          );
        }
        const title = patch.title ?? current.title;
        const angle = patch.angle ?? payload.angle;
        // Edited text is checked again, so the flags shown next to a topic stay true.
        const ruleViolations = topicViolations(title, angle, kit.rules);
        const flags = payload.flags.filter((f) => f.code !== 'rule_violations');
        if (ruleViolations.length > 0) {
          flags.push({
            code: 'rule_violations',
            message: `Breaks ${ruleViolations.length} brand rule(s): ${[
              ...new Set(ruleViolations.map((v) => v.message)),
            ].join('; ')}`,
          });
        }
        // A new audience keeps only the platforms it is on.
        let platforms: Platform[] = payload.platforms;
        const audience = kit.audiences.find((a) => a.id === (patch.audience ?? current.audience));
        if (patch.audience && audience) {
          platforms = platforms.filter((p) => audience.platforms.includes(p));
          if (platforms.length === 0) platforms = [...audience.platforms];
        }
        return {
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(patch.format !== undefined ? { format: patch.format } : {}),
          ...(patch.audience !== undefined ? { audience: patch.audience } : {}),
          ...(patch.plannedFor !== undefined ? { plannedFor: patch.plannedFor } : {}),
          payload: { ...current.payload, angle, platforms, flags, ruleViolations },
        };
      });
    },
    async runPlan(brandId, input) {
      requireLoadedBrand(brandId);
      const { run } = await runtime.plan({ ...input, trigger: 'api' });
      return run;
    },
    listPlanRuns: (brandId, weekStart) => listPlanRuns(db, brandId, weekStart),
    async createNote(brandId, input) {
      requireLoadedBrand(brandId);
      return createNote(db, brandId, input);
    },
    listNotes: (brandId) => listNotes(db, brandId),
    async runSources(brandId) {
      requireLoadedBrand(brandId);
      return runtime.collect();
    },
    async listDrafts(brandId, weekStart) {
      const topics = (await listTopics(db, brandId, weekStart)).filter(
        (t) => t.status === 'approved' || t.status === 'drafted',
      );
      const ids = topics.map((t) => t.id);
      const [posts, runs, signals] = await Promise.all([
        listPostsForTopics(db, ids),
        latestDraftRuns(db, ids),
        getSignals(
          db,
          brandId,
          topics.flatMap((t) => t.signalIds),
        ),
      ]);
      return {
        weekStart,
        topics: topics.map((topic) => ({
          topic,
          posts: posts.filter((p) => p.topicId === topic.id),
          latestRun: runs.get(topic.id) ?? null,
        })),
        signals: signals.map((s) => ({
          id: s.id,
          source: s.source,
          summary: s.summary,
          sourceUrl: s.sourceUrl,
          observedAt: s.observedAt,
        })),
      };
    },
    getPost: (postId) => getPost(db, postId),
    async draftTopic(topicId) {
      return runtime.draft({ topicId, trigger: 'api' });
    },
    async redraftPost(postId, body) {
      const data = redraftBodySchema.parse(body);
      return runtime.redraft({ postId, ...data });
    },
  };
}

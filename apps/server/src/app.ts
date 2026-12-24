import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z, ZodError } from 'zod';
import type {
  BrandInfo,
  BudgetStatus,
  DraftRun,
  DraftsResponse,
  PostDetail,
  RedraftBody,
  RedraftResponse,
  NewNoteInput,
  PlanRun,
  PostListResponse,
  PostSummary,
  TeamNoteRecord,
  Topic,
  TopicDecisionBody,
  TopicsResponse,
  UpdateTopicInput,
} from '@social-autopilot/core';
import { runPlanBodySchema, weekStartSchema } from '@social-autopilot/core';
import type { AssistantRoutesDeps } from './assistant/routes.js';
import type { BrandRoutesDeps } from './brandRoutes.js';
import { registerBrandRoutes } from './brandRoutes.js';
import { registerAssistantRoutes } from './assistant/routes.js';
import type { CalendarRoutesDeps } from './calendar/routes.js';
import { registerCalendarRoutes } from './calendar/routes.js';
import type { MediaRoutesDeps } from './media/routes.js';
import { registerMediaRoutes } from './media/routes.js';
import type { PublishingRoutesDeps } from './publishing/routes.js';
import { registerPublishingRoutes } from './publishing/routes.js';
import { REDACTED, SECRET_FIELDS, redactSecrets } from './publishing/redact.js';
import type { PostingRoutesDeps } from './publishing/manualRoutes.js';
import { registerPostingRoutes } from './publishing/manualRoutes.js';
import type { RenderRoutesDeps } from './renders/routes.js';
import { registerRenderRoutes } from './renders/routes.js';
import type { SourceRunSummary } from './sources/collect.js';
import type { RequestGuard } from './requestGuard.js';
import { registerRequestGuard } from './requestGuard.js';
import { StoreError } from './store/errors.js';

/**
 * What the HTTP layer needs; repository.ts implements it on the database and the runtime.
 *
 * TODO(auth): there is no authentication yet. The server binds to 127.0.0.1 by default
 * (HOST), and `decidedBy`/`createdBy` are taken from the request body as given. Do not expose
 * this API to a network until an auth layer exists.
 */
export interface AppDeps {
  ping(): Promise<void>;
  listPosts(): Promise<PostSummary[]>;
  /** This week's budget for a brand, or null when the brand does not exist. */
  getBudget(brandId: string): Promise<BudgetStatus | null>;
  /** The brand this deployment runs for; brand-scoped routes default to it. */
  brand?: BrandInfo;
  nextWeekStart(): string;
  listTopics(brandId: string, weekStart: string): Promise<TopicsResponse>;
  decideTopic(topicId: string, body: TopicDecisionBody): Promise<Topic>;
  updateTopic(topicId: string, body: UpdateTopicInput): Promise<Topic>;
  runPlan(brandId: string, input: { weekStart: string; force: boolean }): Promise<PlanRun>;
  listPlanRuns(brandId: string, weekStart: string): Promise<PlanRun[]>;
  createNote(brandId: string, input: NewNoteInput): Promise<TeamNoteRecord>;
  listNotes(brandId: string): Promise<TeamNoteRecord[]>;
  runSources(brandId: string): Promise<SourceRunSummary[]>;
  /** The week's approved topics with their platform drafts. */
  listDrafts(brandId: string, weekStart: string): Promise<DraftsResponse>;
  /** A post with its versions, their checks and approvals, or null. */
  getPost(postId: string): Promise<PostDetail | null>;
  draftTopic(topicId: string): Promise<DraftRun>;
  redraftPost(postId: string, body: RedraftBody): Promise<RedraftResponse>;
  /** The media library (issue #27); its routes are registered only when it is given. */
  media?: MediaRoutesDeps;
  /** Rendering (issue #9); its routes are registered only when it is given. */
  renders?: RenderRoutesDeps;
  /** The calendar, approvals and edits (issue #11); registered only when it is given. */
  calendar?: CalendarRoutesDeps;
  /** Connections and publishing (issues #23 and #12); registered only when it is given. */
  publishing?: PublishingRoutesDeps;
  /** Posting by hand (issue #13); registered only when it is given. */
  posting?: PostingRoutesDeps;
  /** The company's assistant (issue #45): its tools, the setup checklist, approval links. */
  assistant?: AssistantRoutesDeps;
  /** The data folder's brand kits: start one, switch (brandRoutes.ts). */
  brands?: BrandRoutesDeps;
}

/**
 * The HTTP log, with every known secret removed (issue #23): request URLs are redacted (the
 * OAuth callback carries `code` and `state`, signed media URLs a signature), cookie and
 * authorization headers are never logged, and any field named like a token is censored.
 */
export function loggerOptions(stream?: { write(line: string): void }) {
  return {
    level: 'info',
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'res.headers["set-cookie"]',
        ...SECRET_FIELDS.map((f) => `*.${f}`),
        ...SECRET_FIELDS.map((f) => `*.*.${f}`),
      ],
      censor: REDACTED,
    },
    serializers: {
      req: (req: { method?: string; url?: string; hostname?: string }) => ({
        method: req.method,
        url: redactSecrets(req.url ?? ''),
        hostname: req.hostname,
      }),
      err: (err: Error) => ({
        type: err.name,
        message: redactSecrets(err.message),
        stack: redactSecrets(err.stack ?? ''),
      }),
    },
    ...(stream ? { stream } : {}),
  };
}

/**
 * Postgres errors raised by the database's own rules (the triggers of migrations 0001, 0005 and
 * 0007): a write the code should have refused first. Reported as a conflict, not a crash.
 */
const RULE_VIOLATIONS = new Set(['23514', '23001']);
const ruleViolation = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  RULE_VIOLATIONS.has((error as { code?: string }).code ?? '');

const STATUS: Record<StoreError['code'], number> = {
  not_found: 404,
  invalid: 400,
  conflict: 409,
  not_approved: 409,
  blocked: 409,
};

const brandQuerySchema = z.object({ brandId: z.string().uuid().optional() });
const weekQuerySchema = brandQuerySchema.extend({ weekStart: weekStartSchema.optional() });
const idParamsSchema = z.object({ id: z.string().uuid() });

/** The built web app, served by the API itself (the local app: one program, one address). */
export interface WebAppOptions {
  /** The web app's build (apps/web/dist): index.html and assets/. */
  dir: string;
}

const WEB_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
  '.map': 'application/json',
};

/** A file name Vite writes into assets/: no folders, so nothing outside it can be named. */
const ASSET_NAME = /^[\w.-]+$/;

/**
 * Serves the web app at `/` and its assets, with the API under `/api` (as nginx does in Docker:
 * the web app calls `/api/...`). The API has no route at `/` or under `/assets`, so the two
 * never meet.
 */
function registerWebApp(app: FastifyInstance, web: WebAppOptions): void {
  const send = async (reply: FastifyReply, path: string, cache: string): Promise<unknown> => {
    const found = await stat(path).catch(() => null);
    if (!found?.isFile()) return reply.code(404).send({ error: 'not found' });
    return reply
      .type(WEB_TYPES[extname(path)] ?? 'application/octet-stream')
      .header('cache-control', cache)
      .header('x-content-type-options', 'nosniff')
      .send(createReadStream(path));
  };
  // index.html names the current assets, so it is never cached; the assets' names carry a hash.
  app.get('/', (_request, reply) => send(reply, join(web.dir, 'index.html'), 'no-cache'));
  app.get('/assets/:file', (request, reply) => {
    const { file } = request.params as { file: string };
    if (!ASSET_NAME.test(file) || file.startsWith('.')) {
      return reply.code(404).send({ error: 'not found' });
    }
    return send(reply, join(web.dir, 'assets', file), 'public, max-age=31536000, immutable');
  });
}

/** `/api/x` → `/x`: the API's routes, behind the prefix the web app calls. */
export function stripApiPrefix(url: string): string {
  if (url !== '/api' && !url.startsWith('/api/') && !url.startsWith('/api?')) return url;
  const rest = url.slice('/api'.length);
  return rest.startsWith('/') ? rest : `/${rest}`;
}

export function buildApp(
  deps: AppDeps,
  options: {
    logger?: boolean;
    logStream?: { write(line: string): void };
    /** Also serve the web app, with the API under `/api`. */
    web?: WebAppOptions;
    /** Refuse other hosts, and changes from other websites (requestGuard.ts). */
    guard?: RequestGuard;
  } = {},
): FastifyInstance {
  const app = Fastify({
    logger: options.logStream
      ? loggerOptions(options.logStream)
      : options.logger
        ? loggerOptions()
        : false,
    ...(options.web
      ? { rewriteUrl: (req: { url?: string }) => stripApiPrefix(req.url ?? '/') }
      : {}),
  });
  // Before any route, the web app's files included.
  if (options.guard) registerRequestGuard(app, options.guard);
  if (options.web) registerWebApp(app, options.web);

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof StoreError) {
      return reply
        .code(STATUS[error.code])
        .send({ error: redactSecrets(error.message), code: error.code, ...(error.details ?? {}) });
    }
    if (error instanceof Error && error.name === 'MediaStoreError') {
      app.log.error(error);
      return reply.code(503).send({ error: error.message, code: 'unavailable' });
    }
    if (ruleViolation(error)) {
      return reply.code(409).send({ error: (error as Error).message, code: 'conflict' });
    }
    if (error instanceof ZodError) {
      const problems = error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
      return reply.code(400).send({ error: problems.join('; '), code: 'invalid' });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: redactSecrets((error as Error).message) });
    }
    app.log.error(error);
    return reply.code(500).send({ error: 'internal error' });
  });

  /** The brand a request is about: `?brandId=`, or the deployment's brand. */
  const brandIdOf = (query: unknown): string => {
    const { brandId } = brandQuerySchema.parse(query ?? {});
    const id = brandId ?? deps.brand?.id;
    if (!id) throw new StoreError('invalid', 'brandId (uuid) is required');
    return id;
  };

  app.get('/health', async (_request, reply) => {
    try {
      await deps.ping();
      return { status: 'ok', database: 'up' };
    } catch (error) {
      app.log.error(error, 'health check: database unreachable');
      return reply.code(503).send({ status: 'degraded', database: 'down' });
    }
  });

  app.get('/brand', async (_request, reply) => {
    if (!deps.brand) return reply.code(404).send({ error: 'no brand loaded' });
    return deps.brand;
  });

  /**
   * Without `weekStart`: every post, newest first (the calendar). With `weekStart`: the week's
   * approved topics, each with its platform drafts, their versions and checks, and the latest
   * draft run.
   */
  app.get('/posts', async (request): Promise<PostListResponse | DraftsResponse> => {
    const query = weekQuerySchema.parse(request.query ?? {});
    if (query.weekStart) return deps.listDrafts(brandIdOf(request.query), query.weekStart);
    return { posts: await deps.listPosts() };
  });

  app.get('/posts/:id', async (request) => {
    const { id } = idParamsSchema.parse(request.params);
    const post = await deps.getPost(id);
    if (!post) throw new StoreError('not_found', `post ${id} not found`);
    return post;
  });

  /**
   * A new version from a person's instruction. 200 with the run whatever its outcome: a budget
   * refusal (`refused`) or a failure carries its reason and `post` is null.
   */
  app.post('/posts/:id/redraft', async (request) => {
    const { id } = idParamsSchema.parse(request.params);
    return deps.redraftPost(id, (request.body ?? {}) as RedraftBody);
  });

  app.get('/budget', async (request, reply) => {
    const query = brandQuerySchema.safeParse(request.query ?? {});
    const brandId = query.success ? (query.data.brandId ?? deps.brand?.id) : undefined;
    if (!brandId) return reply.code(400).send({ error: 'brandId (uuid) is required' });
    const budget = await deps.getBudget(brandId);
    if (!budget) return reply.code(404).send({ error: 'brand not found' });
    return budget;
  });

  // --- Topics (issue #7) ------------------------------------------------------

  app.get('/topics', async (request) => {
    const query = weekQuerySchema.parse(request.query ?? {});
    return deps.listTopics(brandIdOf(request.query), query.weekStart ?? deps.nextWeekStart());
  });

  app.post('/topics/:id/decision', async (request) => {
    const { id } = idParamsSchema.parse(request.params);
    return deps.decideTopic(id, (request.body ?? {}) as TopicDecisionBody);
  });

  app.patch('/topics/:id', async (request) => {
    const { id } = idParamsSchema.parse(request.params);
    return deps.updateTopic(id, (request.body ?? {}) as UpdateTopicInput);
  });

  /**
   * Drafts the topic's platforms that have no post yet, now. 200 with the run whatever its
   * outcome; 409 when the topic is not approved, is being drafted, or has every draft.
   */
  app.post('/topics/:id/draft', async (request) => {
    const { id } = idParamsSchema.parse(request.params);
    return { run: await deps.draftTopic(id) };
  });

  // --- Planner -----------------------------------------------------------------

  /**
   * Runs the planner now. 200 with the run, whatever its outcome: `refused` (budget) and
   * `failed` carry their reason. 409 when the week has proposed topics and `force` is not set.
   */
  app.post('/plan/run', async (request) => {
    const body = runPlanBodySchema.parse(request.body ?? {});
    const run = await deps.runPlan(brandIdOf(request.query), {
      weekStart: body.weekStart ?? deps.nextWeekStart(),
      force: body.force,
    });
    return { run };
  });

  app.get('/plan/runs', async (request) => {
    const query = weekQuerySchema.parse(request.query ?? {});
    const runs = await deps.listPlanRuns(
      brandIdOf(request.query),
      query.weekStart ?? deps.nextWeekStart(),
    );
    return { runs };
  });

  // --- Media library (issue #27) ---------------------------------------------------

  const media = deps.media;
  if (media) app.register(async (scope) => registerMediaRoutes(scope, media, brandIdOf));

  // --- Renders (issue #9) ------------------------------------------------------------

  const renders = deps.renders;
  if (renders) registerRenderRoutes(app, renders);

  // --- Calendar, approvals and edits (issue #11) ------------------------------------------

  const calendar = deps.calendar;
  if (calendar) registerCalendarRoutes(app, calendar);

  // --- Connections and publishing (issues #23 and #12) ------------------------------------

  const publishing = deps.publishing;
  if (publishing) registerPublishingRoutes(app, publishing);
  // --- Posting by hand (issue #13) ---------------------------------------------------------

  const posting = deps.posting;
  if (posting) registerPostingRoutes(app, posting);

  // --- The company's assistant (issue #45) -------------------------------------------------

  const assistant = deps.assistant;
  if (assistant) registerAssistantRoutes(app, assistant);
  if (deps.brands) registerBrandRoutes(app, deps.brands);

  // --- Team notes and sources ----------------------------------------------------

  app.post('/notes', async (request, reply) => {
    const note = await deps.createNote(brandIdOf(request.query), request.body as NewNoteInput);
    return reply.code(201).send(note);
  });

  app.get('/notes', async (request) => ({ notes: await deps.listNotes(brandIdOf(request.query)) }));

  /** Collects every source now (the worker also does it on its schedule). */
  app.post('/sources/run', async (request) => ({
    runs: await deps.runSources(brandIdOf(request.query)),
  }));

  return app;
}

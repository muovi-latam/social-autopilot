import { sql } from 'kysely';
import type { Kysely, Selectable, Transaction } from 'kysely';
import type {
  CombinedCheck,
  DraftCheck,
  RenderCheck,
  RenderFile,
  RenderSet,
  RenderSlot,
} from '@social-autopilot/core';
import { renderCheckSchema, renderSlotSchema } from '@social-autopilot/core';
import type { Database, RenderSetsTable, RendersTable } from '../db/types.js';
import { StoreError, notFound } from './errors.js';
import { iso, isoOrNull } from './rows.js';

/**
 * Render sets, their files and their video jobs (issue #9, migration 0006). A render set is
 * the render of one version; it is queued by a trigger when the version is written, or by a
 * person asking to render again, and the worker claims it with a lease (`locked_until`).
 */

type Db = Kysely<Database>;
type Trx = Transaction<Database>;

const toFile = (row: Selectable<RendersTable>): RenderFile => ({
  id: row.id,
  renderSetId: row.render_set_id,
  postVersionId: row.post_version_id,
  kind: row.kind,
  index: row.index,
  mime: row.mime,
  width: row.width,
  height: row.height,
  durationSeconds: row.duration_seconds === null ? null : Number(row.duration_seconds),
  sizeBytes: Number(row.size_bytes),
  createdAt: iso(row.created_at),
});

export const toRenderSet = (row: Selectable<RenderSetsTable>, files: RenderFile[]): RenderSet => ({
  id: row.id,
  postId: row.post_id,
  postVersionId: row.post_version_id,
  trigger: row.trigger,
  status: row.status,
  reason: row.reason,
  requestedBy: row.requested_by,
  slots: renderSlotSchema.array().parse(row.slots ?? []),
  checks: renderCheckSchema.array().parse(row.checks ?? []),
  aiBadge: row.ai_badge,
  voice: row.voice,
  files: files.sort((a, b) => a.index - b.index),
  queuedAt: iso(row.queued_at),
  startedAt: isoOrNull(row.started_at),
  finishedAt: isoOrNull(row.finished_at),
});

async function withFiles(db: Db, rows: Selectable<RenderSetsTable>[]): Promise<RenderSet[]> {
  if (rows.length === 0) return [];
  const files = await db
    .selectFrom('renders')
    .selectAll()
    .where(
      'render_set_id',
      'in',
      rows.map((r) => r.id),
    )
    .execute();
  return rows.map((row) =>
    toRenderSet(row, files.filter((f) => f.render_set_id === row.id).map(toFile)),
  );
}

/** Every render set of the posts, newest first per post. */
export async function listRenderSets(
  db: Db,
  postIds: readonly string[],
): Promise<Map<string, RenderSet[]>> {
  const out = new Map<string, RenderSet[]>();
  if (postIds.length === 0) return out;
  const rows = await db
    .selectFrom('render_sets')
    .selectAll()
    .where('post_id', 'in', [...new Set(postIds)])
    .orderBy('queued_at', 'desc')
    .orderBy('id')
    .execute();
  for (const set of await withFiles(db, rows)) {
    out.set(set.postId, [...(out.get(set.postId) ?? []), set]);
  }
  return out;
}

export async function getRenderSet(db: Db, id: string): Promise<RenderSet | null> {
  const row = await db
    .selectFrom('render_sets')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirst();
  if (!row) return null;
  const [set] = await withFiles(db, [row]);
  return set ?? null;
}

/**
 * The version's latest finished render: the one whose files and checks are shown with it.
 * `sets` is newest first.
 */
export const currentRender = (sets: readonly RenderSet[], versionId: string) =>
  sets.find((s) => s.postVersionId === versionId && s.status === 'done') ?? null;

/** A version's drafting checks followed by those of its current render. */
export function combineChecks(
  draft: readonly DraftCheck[],
  render: readonly RenderCheck[],
): CombinedCheck[] {
  return [
    ...draft.map((c) => ({
      source: 'draft' as const,
      code: c.code,
      severity: c.severity,
      where: c.where,
      message: c.message,
      ...(c.match !== undefined ? { match: c.match } : {}),
      ...(c.mediaId !== undefined ? { mediaId: c.mediaId } : {}),
    })),
    ...render.map((c) => ({ source: 'render' as const, ...c })),
  ];
}

/**
 * Queues a render of the post's latest version, asked for by a person. When that version
 * already has a render queued or running, that one is returned and nothing is added.
 */
export async function queueRender(
  db: Db,
  input: { postId: string; requestedBy: string },
): Promise<RenderSet> {
  const requestedBy = input.requestedBy.trim();
  if (!requestedBy) throw new StoreError('invalid', 'requestedBy is required');
  const id = await db.transaction().execute(async (trx) => {
    const post = await trx
      .selectFrom('posts')
      .select(['id', 'brand_id', 'status'])
      .where('id', '=', input.postId)
      .forUpdate()
      .executeTakeFirst();
    if (!post) throw notFound('post', input.postId);
    if (post.status === 'published') {
      throw new StoreError('conflict', `post ${post.id} is already published`);
    }
    const version = await trx
      .selectFrom('post_versions')
      .select(['id', 'content'])
      .where('post_id', '=', post.id)
      .orderBy('version_number', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (!version) throw new StoreError('invalid', `post ${post.id} has no version`);
    const content = version.content as { mediaPlan?: { templateId?: string | null } };
    if (!content.mediaPlan?.templateId) {
      throw new StoreError('invalid', `post ${post.id} has no template: nothing to render`);
    }
    const active = await trx
      .selectFrom('render_sets')
      .select('id')
      .where('post_version_id', '=', version.id)
      .where('status', 'in', ['queued', 'rendering'])
      .executeTakeFirst();
    if (active) return active.id;
    const row = await trx
      .insertInto('render_sets')
      .values({
        brand_id: post.brand_id,
        post_id: post.id,
        post_version_id: version.id,
        trigger: 'retry',
        requested_by: requestedBy,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
  const set = await getRenderSet(db, id);
  if (!set) throw notFound('render set', id);
  return set;
}

/**
 * Takes the oldest render set that is ready for the worker, with a lease: a queued set, or a
 * rendering set whose lease ran out (its worker died) or that waited for video jobs that have
 * all finished. Two workers never get the same set.
 */
export async function claimRenderSet(
  db: Db,
  brandId: string,
  leaseMs: number,
): Promise<Selectable<RenderSetsTable> | null> {
  const row = await db
    .updateTable('render_sets')
    .set({
      status: 'rendering',
      started_at: sql<Date>`coalesce(started_at, now())`,
      locked_until: sql<Date>`now() + ${`${Math.ceil(leaseMs / 1000)} seconds`}::interval`,
    })
    .where('id', '=', (eb) =>
      eb
        .selectFrom('render_sets as s')
        .select('s.id')
        .where('s.brand_id', '=', brandId)
        .where('s.status', 'in', ['queued', 'rendering'])
        .where((w) =>
          w.or([w('s.locked_until', 'is', null), w('s.locked_until', '<', sql<Date>`now()`)]),
        )
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom('render_video_jobs as j')
                .select('j.id')
                .whereRef('j.render_set_id', '=', 's.id')
                .where('j.status', '=', 'pending'),
            ),
          ),
        )
        .orderBy('s.queued_at')
        .limit(1)
        .forUpdate()
        .skipLocked(),
    )
    .returningAll()
    .executeTakeFirst();
  return row ?? null;
}

/** Stores the slots resolved so far (and their checks); the set keeps its lease. */
export async function saveRenderSlots(
  db: Db | Trx,
  id: string,
  slots: RenderSlot[],
  checks: RenderCheck[],
): Promise<void> {
  await db
    .updateTable('render_sets')
    .set({ slots: JSON.stringify(slots), checks: JSON.stringify(checks) })
    .where('id', '=', id)
    .where('status', '=', 'rendering')
    .execute();
}

/** Gives the set back without finishing it (it waits for a video job). */
export async function releaseRenderLease(db: Db, id: string): Promise<void> {
  await db.updateTable('render_sets').set({ locked_until: null }).where('id', '=', id).execute();
}

export interface NewRenderFile {
  kind: 'image' | 'video';
  index: number;
  storageKey: string;
  mime: 'image/png' | 'video/mp4';
  width: number;
  height: number;
  durationSeconds: number | null;
  sizeBytes: number;
  report: unknown;
}

/**
 * Marks the set done with all its files, in one transaction: a set is either done with every
 * file or has none.
 */
export async function finishRenderSet(
  db: Db,
  id: string,
  input: {
    files: NewRenderFile[];
    slots: RenderSlot[];
    checks: RenderCheck[];
    aiBadge: boolean;
    voice: boolean;
  },
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const set = await trx
      .selectFrom('render_sets')
      .select(['id', 'post_version_id', 'status'])
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!set) throw notFound('render set', id);
    if (set.status !== 'rendering') {
      throw new StoreError('conflict', `render set ${id} is ${set.status}`);
    }
    if (input.files.length > 0) {
      await trx
        .insertInto('renders')
        .values(
          input.files.map((f) => ({
            render_set_id: id,
            post_version_id: set.post_version_id,
            kind: f.kind,
            index: f.index,
            storage_key: f.storageKey,
            mime: f.mime,
            width: f.width,
            height: f.height,
            duration_seconds: f.durationSeconds,
            size_bytes: f.sizeBytes,
            report: JSON.stringify(f.report ?? {}),
          })),
        )
        .execute();
    }
    await trx
      .updateTable('render_sets')
      .set({
        status: 'done',
        finished_at: new Date(),
        locked_until: null,
        slots: JSON.stringify(input.slots),
        checks: JSON.stringify(input.checks),
        ai_badge: input.aiBadge,
        voice: input.voice,
      })
      .where('id', '=', id)
      .execute();
  });
}

export async function failRenderSet(
  db: Db,
  id: string,
  reason: string,
  extra: { slots?: RenderSlot[]; checks?: RenderCheck[] } = {},
): Promise<void> {
  await db
    .updateTable('render_sets')
    .set({
      status: 'failed',
      reason,
      finished_at: new Date(),
      locked_until: null,
      ...(extra.slots ? { slots: JSON.stringify(extra.slots) } : {}),
      ...(extra.checks ? { checks: JSON.stringify(extra.checks) } : {}),
    })
    .where('id', '=', id)
    .where('status', 'in', ['queued', 'rendering'])
    .execute();
}

/** The stored file of a render, for serving it. */
export async function getRenderFile(
  db: Db,
  id: string,
): Promise<{ file: RenderFile; storageKey: string } | null> {
  const row = await db.selectFrom('renders').selectAll().where('id', '=', id).executeTakeFirst();
  return row ? { file: toFile(row), storageKey: row.storage_key } : null;
}

// --- Video jobs ----------------------------------------------------------------------

export async function insertVideoJob(
  db: Db,
  input: { renderSetId: string; slotIndex: number; job: unknown },
): Promise<void> {
  await db
    .insertInto('render_video_jobs')
    .values({
      render_set_id: input.renderSetId,
      slot_index: input.slotIndex,
      job: JSON.stringify(input.job),
    })
    .execute();
}

export interface PendingVideoJob {
  id: string;
  renderSetId: string;
  slotIndex: number;
  job: unknown;
}

/** A pending job claimed by this worker until `lease`. */
export interface ClaimedVideoJob extends PendingVideoJob {
  lease: Date;
}

export type VideoJobOutcome =
  | { status: 'pending' }
  | { status: 'done'; mediaId: string; slot: RenderSlot }
  | { status: 'failed'; error: string; slot: RenderSlot; check: RenderCheck };

/**
 * Takes the oldest pending video job of the brand whose render set is free, with the set's
 * lease (`locked_until`): two workers never poll the same job, and a job whose worker died is
 * taken again once the lease runs out. A short transaction: no lock is held while the job is
 * polled. A set waiting for video jobs is not rendered (claimRenderSet), so the set's lease is
 * free for this. Returns the job and the lease's end, which also identifies the claim.
 */
export async function claimVideoJob(
  db: Db,
  brandId: string,
  leaseMs: number,
  excludeIds: readonly string[] = [],
): Promise<ClaimedVideoJob | null> {
  return db.transaction().execute(async (trx) => {
    const row = await trx
      .selectFrom('render_video_jobs as j')
      .innerJoin('render_sets as s', 's.id', 'j.render_set_id')
      .select(['j.id', 'j.render_set_id', 'j.slot_index', 'j.job'])
      .where('j.status', '=', 'pending')
      .where('s.brand_id', '=', brandId)
      .where((w) =>
        w.or([w('s.locked_until', 'is', null), w('s.locked_until', '<', sql<Date>`now()`)]),
      )
      .$if(excludeIds.length > 0, (q) => q.where('j.id', 'not in', [...excludeIds]))
      .orderBy('j.created_at')
      .limit(1)
      .forUpdate()
      .skipLocked()
      .executeTakeFirst();
    if (!row) return null;
    // Whole milliseconds, so the lease read back into a Date still names this claim exactly.
    const set = await trx
      .updateTable('render_sets')
      .set({
        locked_until: sql<Date>`date_trunc('milliseconds', now() + ${`${Math.ceil(leaseMs / 1000)} seconds`}::interval)`,
      })
      .where('id', '=', row.render_set_id)
      .returning('locked_until')
      .executeTakeFirstOrThrow();
    if (!set.locked_until) throw new Error(`render set ${row.render_set_id}: lease not taken`);
    return {
      id: row.id,
      renderSetId: row.render_set_id,
      slotIndex: row.slot_index,
      job: row.job,
      lease: set.locked_until,
    };
  });
}

/** Gives a claimed job's render set back, unless the lease ran out and another took it. */
export async function releaseVideoJob(db: Db, claimed: ClaimedVideoJob): Promise<void> {
  await db
    .updateTable('render_sets')
    .set({ locked_until: null })
    .where('id', '=', claimed.renderSetId)
    .where('locked_until', '=', claimed.lease)
    .execute();
}

/**
 * Writes a claimed job's outcome once, in one short transaction with the render set's slot and
 * checks, and gives the set back. A finished job cannot change again (the trigger of migration
 * 0006), so when another worker settled it first nothing is written. Returns whether this call
 * wrote it.
 */
export async function settleVideoJob(
  db: Db,
  claimed: ClaimedVideoJob,
  outcome: Exclude<VideoJobOutcome, { status: 'pending' }>,
): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    const job = await trx
      .selectFrom('render_video_jobs')
      .select('status')
      .where('id', '=', claimed.id)
      .forUpdate()
      .executeTakeFirst();
    const set = await trx
      .selectFrom('render_sets')
      .select(['slots', 'checks', 'locked_until'])
      .where('id', '=', claimed.renderSetId)
      .forUpdate()
      .executeTakeFirst();
    const ours = set?.locked_until?.getTime() === claimed.lease.getTime();
    if (job?.status !== 'pending') {
      if (ours) {
        await trx
          .updateTable('render_sets')
          .set({ locked_until: null })
          .where('id', '=', claimed.renderSetId)
          .execute();
      }
      return false;
    }
    await trx
      .updateTable('render_video_jobs')
      .set({
        status: outcome.status,
        finished_at: new Date(),
        media_id: outcome.status === 'done' ? outcome.mediaId : null,
        error: outcome.status === 'failed' ? outcome.error : null,
      })
      .where('id', '=', claimed.id)
      .execute();
    if (set) {
      const slots = renderSlotSchema
        .array()
        .parse(set.slots ?? [])
        .map((s) => (s.slotIndex === claimed.slotIndex ? outcome.slot : s));
      const checks = renderCheckSchema.array().parse(set.checks ?? []);
      if (outcome.status === 'failed') checks.push(outcome.check);
      await trx
        .updateTable('render_sets')
        .set({
          slots: JSON.stringify(slots),
          checks: JSON.stringify(checks),
          ...(ours ? { locked_until: null } : {}),
        })
        .where('id', '=', claimed.renderSetId)
        .execute();
    }
    return true;
  });
}

/**
 * Handles one pending video job: claims it (claimVideoJob), runs `handle` with no transaction
 * open (it polls the provider and saves the clip), then settles the outcome (settleVideoJob).
 * A `pending` outcome or an error gives the job back as it was, for the next sweep; its cost is
 * settled once whatever happens (store/costs.ts). Returns the job's id, or null when no job was
 * waiting.
 */
export async function withPendingVideoJob(
  db: Db,
  brandId: string,
  leaseMs: number,
  handle: (job: PendingVideoJob) => Promise<VideoJobOutcome>,
  excludeIds: readonly string[] = [],
): Promise<string | null> {
  const claimed = await claimVideoJob(db, brandId, leaseMs, excludeIds);
  if (!claimed) return null;
  let settled = false;
  try {
    const outcome = await handle({
      id: claimed.id,
      renderSetId: claimed.renderSetId,
      slotIndex: claimed.slotIndex,
      job: claimed.job,
    });
    if (outcome.status !== 'pending') {
      await settleVideoJob(db, claimed, outcome);
      settled = true;
    }
  } finally {
    if (!settled) await releaseVideoJob(db, claimed);
  }
  return claimed.id;
}

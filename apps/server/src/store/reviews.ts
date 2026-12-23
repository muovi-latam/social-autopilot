import type { Kysely, Selectable } from 'kysely';
import type {
  CheckAcknowledgement,
  ModelReview,
  PostVersion,
  RenderSet,
  VersionReview,
} from '@social-autopilot/core';
import { buildReview, modelReviewSchema } from '@social-autopilot/core';
import type {
  CheckAcknowledgementsTable,
  Database,
  VersionModelReviewsTable,
} from '../db/types.js';
import { iso } from './rows.js';

/**
 * What the review of a version is built from, beyond the version itself (issue #10): the
 * acknowledged figures and quotes, the check model's rubric and the library media that cannot
 * be used now. The review itself is core's `buildReview`, the same rules the approval gate and
 * the database trigger of migration 0007 apply.
 */

type Db = Kysely<Database>;

const toAcknowledgement = (row: Selectable<CheckAcknowledgementsTable>): CheckAcknowledgement => ({
  id: row.id,
  postVersionId: row.post_version_id,
  checkId: `draft:${row.check_index}`,
  code: row.code,
  match: row.match,
  acknowledgedBy: row.acknowledged_by,
  acknowledgedAt: iso(row.acknowledged_at),
});

export const toModelReview = (row: Selectable<VersionModelReviewsTable>): ModelReview =>
  modelReviewSchema.parse({
    postVersionId: row.post_version_id,
    status: row.status,
    model: row.model,
    scores: row.scores ?? null,
    reason: row.reason,
    sameProvider: row.same_provider,
    createdAt: iso(row.created_at),
  });

const group = <T>(rows: readonly T[], key: (row: T) => string) => {
  const out = new Map<string, T[]>();
  for (const row of rows) out.set(key(row), [...(out.get(key(row)) ?? []), row]);
  return out;
};

export async function listAcknowledgements(
  db: Db,
  versionIds: readonly string[],
): Promise<Map<string, CheckAcknowledgement[]>> {
  if (versionIds.length === 0) return new Map();
  const rows = await db
    .selectFrom('check_acknowledgements')
    .selectAll()
    .where('post_version_id', 'in', [...new Set(versionIds)])
    .orderBy('check_index')
    .execute();
  return group(rows.map(toAcknowledgement), (a) => a.postVersionId);
}

export async function listModelReviews(
  db: Db,
  versionIds: readonly string[],
): Promise<Map<string, ModelReview>> {
  if (versionIds.length === 0) return new Map();
  const rows = await db
    .selectFrom('version_model_reviews')
    .selectAll()
    .where('post_version_id', 'in', [...new Set(versionIds)])
    .execute();
  return new Map(rows.map((row) => [row.post_version_id, toModelReview(row)]));
}

export type UnusableMedia = { slot: string; mediaId: string; reason: string };

export async function listUnusableMedia(
  db: Db,
  versionIds: readonly string[],
): Promise<Map<string, UnusableMedia[]>> {
  if (versionIds.length === 0) return new Map();
  const rows = await db
    .selectFrom('media_usages as u')
    .innerJoin('media_items as m', 'm.id', 'u.media_id')
    .select(['u.post_version_id', 'u.slot', 'u.slot_index', 'm.id', 'm.deleted_at'])
    .where('u.post_version_id', 'in', [...new Set(versionIds)])
    .where('m.usable', '=', false)
    .orderBy('u.slot_index')
    .execute();
  const items = rows.map((r) => ({
    versionId: r.post_version_id,
    slot: r.slot,
    mediaId: r.id,
    reason: r.deleted_at
      ? 'the library item was deleted'
      : 'the library item shows people and no consent is recorded',
  }));
  const grouped = group(items, (i) => i.versionId);
  return new Map(
    [...grouped].map(([k, v]) => [
      k,
      v.map(({ slot, mediaId, reason }) => ({ slot, mediaId, reason })),
    ]),
  );
}

/** The reviews of a post's versions, by version id. `renders` is the post's sets, newest first. */
export async function reviewVersions(
  db: Db,
  versions: readonly Pick<PostVersion, 'id' | 'content' | 'checks' | 'quality'>[],
  renders: readonly RenderSet[],
): Promise<Map<string, VersionReview>> {
  const ids = versions.map((v) => v.id);
  const [acks, models, media] = await Promise.all([
    listAcknowledgements(db, ids),
    listModelReviews(db, ids),
    listUnusableMedia(db, ids),
  ]);
  return new Map(
    versions.map((version) => [
      version.id,
      buildReview({
        version,
        renders: renders.filter((r) => r.postVersionId === version.id),
        acknowledgements: acks.get(version.id) ?? [],
        unusableMedia: media.get(version.id) ?? [],
        modelReview: models.get(version.id) ?? null,
      }),
    ]),
  );
}

export interface NewModelReview {
  postVersionId: string;
  status: ModelReview['status'];
  model: string | null;
  scores: ModelReview['scores'];
  reason: string | null;
  sameProvider: boolean;
}

/** Stores a version's model review once; a second one for the same version is ignored. */
export async function saveModelReview(db: Db, input: NewModelReview): Promise<void> {
  await db
    .insertInto('version_model_reviews')
    .values({
      post_version_id: input.postVersionId,
      status: input.status,
      model: input.model,
      scores: input.scores ? JSON.stringify(input.scores) : null,
      reason: input.reason,
      same_provider: input.sameProvider,
    })
    .onConflict((oc) => oc.column('post_version_id').doNothing())
    .execute();
}

/**
 * The latest version of every draft post of the brand that has no model review yet, oldest
 * first: what the review sweep works on.
 */
export async function listVersionsToReview(
  db: Db,
  brandId: string,
  limit: number,
): Promise<{ postId: string; versionId: string }[]> {
  const rows = await db
    .selectFrom('posts as p')
    .innerJoin('post_versions as v', 'v.post_id', 'p.id')
    .leftJoin('version_model_reviews as r', 'r.post_version_id', 'v.id')
    .select(['p.id as postId', 'v.id as versionId'])
    .where('p.brand_id', '=', brandId)
    .where('p.status', '=', 'draft')
    .where('r.post_version_id', 'is', null)
    .where(({ eb, selectFrom }) =>
      eb(
        'v.version_number',
        '=',
        selectFrom('post_versions as l')
          .select(({ fn }) => fn.max('l.version_number').as('n'))
          .whereRef('l.post_id', '=', 'p.id'),
      ),
    )
    .orderBy('v.created_at')
    .limit(limit)
    .execute();
  return rows;
}

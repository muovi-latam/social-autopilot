import type { Kysely, Selectable } from 'kysely';
import type {
  DraftCheck,
  DraftGeneration,
  PostContent,
  Proposal,
  QualityCheck,
} from '@social-autopilot/core';
import {
  draftCheckSchema,
  draftGenerationSchema,
  postContentSchema,
  qualityCheckSchema,
} from '@social-autopilot/core';
import type { Database, PostProposalsTable } from '../db/types.js';
import { StoreError, notFound } from './errors.js';
import { insertVersion, latestVersion, lockPost } from './posts.js';
import { iso, isoOrNull } from './rows.js';

/**
 * Proposals (issue #11): a new version a model proposed from a person's instruction. Nothing
 * changes until a person accepts one (a new version, written here) or discards it. A proposal
 * made on a version that is no longer the latest is stale and cannot be accepted (checked here
 * and by the trigger of migration 0007).
 */

type Db = Kysely<Database>;

function toProposal(
  row: Selectable<PostProposalsTable>,
  baseVersionNumber: number,
  latestVersionId: string | null,
): Proposal {
  return {
    id: row.id,
    postId: row.post_id,
    baseVersionId: row.base_version_id,
    baseVersionNumber,
    instruction: row.instruction,
    requestedBy: row.requested_by,
    status: row.status,
    content: postContentSchema.parse(row.content),
    templateId: row.template_id,
    checks: draftCheckSchema.array().parse(row.checks ?? []),
    quality: qualityCheckSchema.array().parse(row.quality ?? []),
    generation: row.generation ? draftGenerationSchema.parse(row.generation) : null,
    acceptedVersionId: row.accepted_version_id,
    decidedBy: row.decided_by,
    decidedAt: isoOrNull(row.decided_at),
    createdAt: iso(row.created_at),
    stale: row.status === 'proposed' && row.base_version_id !== latestVersionId,
  };
}

async function withContext(db: Db, rows: Selectable<PostProposalsTable>[]): Promise<Proposal[]> {
  if (rows.length === 0) return [];
  const versions = await db
    .selectFrom('post_versions')
    .select(['id', 'post_id', 'version_number'])
    .where('post_id', 'in', [...new Set(rows.map((r) => r.post_id))])
    .execute();
  const number = new Map(versions.map((v) => [v.id, v.version_number]));
  const latest = new Map<string, { id: string; n: number }>();
  for (const v of versions) {
    const current = latest.get(v.post_id);
    if (!current || v.version_number > current.n)
      latest.set(v.post_id, { id: v.id, n: v.version_number });
  }
  return rows.map((row) =>
    toProposal(row, number.get(row.base_version_id) ?? 0, latest.get(row.post_id)?.id ?? null),
  );
}

export interface NewProposal {
  brandId: string;
  postId: string;
  baseVersionId: string;
  instruction: string;
  requestedBy: string;
  content: PostContent;
  templateId: string | null;
  checks: DraftCheck[];
  quality: QualityCheck[];
  generation: DraftGeneration | null;
}

export async function createProposal(db: Db, input: NewProposal): Promise<Proposal> {
  const row = await db
    .insertInto('post_proposals')
    .values({
      brand_id: input.brandId,
      post_id: input.postId,
      base_version_id: input.baseVersionId,
      instruction: input.instruction,
      requested_by: input.requestedBy,
      content: JSON.stringify(postContentSchema.parse(input.content)),
      template_id: input.templateId,
      checks: JSON.stringify(input.checks),
      quality: JSON.stringify(input.quality),
      generation: input.generation ? JSON.stringify(input.generation) : null,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const [proposal] = await withContext(db, [row]);
  if (!proposal) throw notFound('proposal', row.id);
  return proposal;
}

export async function getProposal(db: Db, id: string): Promise<Proposal | null> {
  const row = await db
    .selectFrom('post_proposals')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirst();
  if (!row) return null;
  const [proposal] = await withContext(db, [row]);
  return proposal ?? null;
}

/** A post's proposals, newest first. */
export async function listProposals(db: Db, postId: string): Promise<Proposal[]> {
  const rows = await db
    .selectFrom('post_proposals')
    .selectAll()
    .where('post_id', '=', postId)
    .orderBy('created_at', 'desc')
    .orderBy('id')
    .execute();
  return withContext(db, rows);
}

/**
 * Accepts a proposal: its content becomes the post's next version (written by the drafter, at
 * the request of the person who gave the instruction, accepted by `by`), which resets an
 * approval and queues a render like any new version. Refused when the proposal is decided, or
 * stale: the post has a newer version than the one it was made on.
 */
export async function acceptProposal(
  db: Db,
  input: { proposalId: string; by: string },
): Promise<{ proposal: Proposal; versionId: string }> {
  const by = input.by.trim();
  if (!by) throw new StoreError('invalid', 'by is required');
  const versionId = await db.transaction().execute(async (trx) => {
    const row = await trx
      .selectFrom('post_proposals')
      .selectAll()
      .where('id', '=', input.proposalId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw notFound('proposal', input.proposalId);
    if (row.status !== 'proposed') {
      throw new StoreError('conflict', `proposal ${row.id} is already ${row.status}`);
    }
    const post = await lockPost(trx, row.post_id);
    if (post.status === 'published') {
      throw new StoreError('conflict', `post ${post.id} is already published`);
    }
    const latest = await latestVersion(trx, post.id);
    if (!latest || latest.id !== row.base_version_id) {
      throw new StoreError(
        'conflict',
        `proposal ${row.id} is stale: it was made on an older version, and the post is at version ${latest?.version_number ?? 0}; ask again`,
      );
    }
    const generation = row.generation ? draftGenerationSchema.parse(row.generation) : null;
    const version = await insertVersion(trx, post.id, latest.version_number + 1, {
      content: postContentSchema.parse(row.content),
      templateId: row.template_id,
      createdBy: 'drafter',
      instruction: row.instruction,
      checks: draftCheckSchema.array().parse(row.checks ?? []),
      quality: qualityCheckSchema.array().parse(row.quality ?? []),
      generation: generation ? { ...generation, requestedBy: row.requested_by } : null,
    });
    if (post.status === 'rejected' || post.status === 'failed') {
      await trx
        .updateTable('posts')
        .set({ status: 'draft', updated_at: new Date() })
        .where('id', '=', post.id)
        .execute();
    }
    await trx
      .updateTable('post_proposals')
      .set({
        status: 'accepted',
        accepted_version_id: version.id,
        decided_by: by,
        decided_at: new Date(),
      })
      .where('id', '=', row.id)
      .execute();
    return version.id;
  });
  const proposal = await getProposal(db, input.proposalId);
  if (!proposal) throw notFound('proposal', input.proposalId);
  return { proposal, versionId };
}

/** Discards a proposal (stale or not): nothing else changes. */
export async function discardProposal(
  db: Db,
  input: { proposalId: string; by: string },
): Promise<Proposal> {
  const by = input.by.trim();
  if (!by) throw new StoreError('invalid', 'by is required');
  const updated = await db
    .updateTable('post_proposals')
    .set({ status: 'discarded', decided_by: by, decided_at: new Date() })
    .where('id', '=', input.proposalId)
    .where('status', '=', 'proposed')
    .returning('id')
    .executeTakeFirst();
  if (!updated) {
    const existing = await getProposal(db, input.proposalId);
    if (!existing) throw notFound('proposal', input.proposalId);
    throw new StoreError('conflict', `proposal ${existing.id} is already ${existing.status}`);
  }
  const proposal = await getProposal(db, input.proposalId);
  if (!proposal) throw notFound('proposal', input.proposalId);
  return proposal;
}

import { sql } from 'kysely';
import type { Kysely, Selectable } from 'kysely';
import type {
  MediaItem,
  MediaItemSource,
  MediaKind,
  MediaListFilters,
  MediaMime,
  UpdateMediaInput,
} from '@social-autopilot/core';
import { mediaListQuerySchema, normaliseTags, updateMediaSchema } from '@social-autopilot/core';
import type { Database, MediaItemsTable } from '../db/types.js';
import { StoreError, notFound } from './errors.js';
import { iso, isoOrNull } from './rows.js';

/**
 * The media library's rows (issue #27): items, their consent and tags, soft deletion, and the
 * library search the drafter uses. The rules here (consent before use, no deletion while a
 * scheduled or published post uses an item) are enforced again by the triggers of migration
 * 0005.
 */

type Db = Kysely<Database>;
type Row = Selectable<MediaItemsTable>;

export const toMediaItem = (row: Row): MediaItem => ({
  id: row.id,
  brandId: row.brand_id,
  kind: row.kind,
  mime: row.mime,
  sizeBytes: Number(row.size_bytes),
  width: row.width,
  height: row.height,
  durationSeconds: row.duration_seconds === null ? null : Number(row.duration_seconds),
  sha256: row.sha256,
  tags: row.tags,
  description: row.description,
  alt: row.alt,
  source: row.source,
  aiProvider: row.ai_provider,
  aiModel: row.ai_model,
  peopleVisible: row.people_visible,
  consent:
    row.consent_recorded_by && row.consent_recorded_at
      ? {
          recordedBy: row.consent_recorded_by,
          recordedAt: iso(row.consent_recorded_at),
          scope: row.consent_scope,
        }
      : null,
  usable: row.usable,
  hasThumbnail: row.thumb_key !== null,
  uploadedBy: row.uploaded_by,
  createdAt: iso(row.created_at),
  updatedAt: iso(row.updated_at),
  deletedAt: isoOrNull(row.deleted_at),
});

const ITEM_COLUMNS = [
  'id',
  'brand_id',
  'kind',
  'mime',
  'size_bytes',
  'width',
  'height',
  'duration_seconds',
  'sha256',
  'storage_key',
  'thumb_key',
  'tags',
  'description',
  'alt',
  'source',
  'ai_provider',
  'ai_model',
  'people_visible',
  'consent_recorded_by',
  'consent_recorded_at',
  'consent_scope',
  'uploaded_by',
  'created_at',
  'updated_at',
  'deleted_at',
  'usable',
] as const;

export interface NewMediaItem {
  brandId: string;
  kind: MediaKind;
  mime: MediaMime;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  durationSeconds: number | null;
  sha256: string;
  storageKey: string;
  thumbKey: string | null;
  tags: string[];
  description: string | null;
  alt: string | null;
  source: MediaItemSource;
  aiProvider: string | null;
  aiModel: string | null;
  peopleVisible: boolean;
  consent: { recordedBy: string; scope: string | null } | null;
  uploadedBy: string;
  now?: Date;
}

/** The stored files of an item, for serving them. */
export interface MediaFiles {
  item: MediaItem;
  storageKey: string;
  thumbKey: string | null;
}

async function itemRow(db: Db, id: string) {
  return db
    .selectFrom('media_items')
    .select([...ITEM_COLUMNS])
    .where('id', '=', id)
    .executeTakeFirst() as Promise<Row | undefined>;
}

export async function findMediaBySha(
  db: Db,
  brandId: string,
  sha256: string,
): Promise<MediaItem | null> {
  const row = (await db
    .selectFrom('media_items')
    .select([...ITEM_COLUMNS])
    .where('brand_id', '=', brandId)
    .where('sha256', '=', sha256)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()) as Row | undefined;
  return row ? toMediaItem(row) : null;
}

const isUniqueViolation = (error: unknown) =>
  typeof error === 'object' && error !== null && (error as { code?: string }).code === '23505';

/**
 * Adds an item. The same file (by `sha256`) already in the brand's library is returned with
 * `duplicate: true` and nothing is written, also when two uploads race.
 */
export async function insertMediaItem(
  db: Db,
  input: NewMediaItem,
): Promise<{ item: MediaItem; duplicate: boolean }> {
  const existing = await findMediaBySha(db, input.brandId, input.sha256);
  if (existing) return { item: existing, duplicate: true };
  const now = input.now ?? new Date();
  try {
    const row = (await db
      .insertInto('media_items')
      .values({
        brand_id: input.brandId,
        kind: input.kind,
        mime: input.mime,
        size_bytes: input.sizeBytes,
        width: input.width,
        height: input.height,
        duration_seconds: input.durationSeconds,
        sha256: input.sha256,
        storage_key: input.storageKey,
        thumb_key: input.thumbKey,
        tags: normaliseTags(input.tags),
        description: input.description,
        alt: input.alt,
        source: input.source,
        ai_provider: input.aiProvider,
        ai_model: input.aiModel,
        people_visible: input.peopleVisible,
        consent_recorded_by: input.consent?.recordedBy ?? null,
        consent_recorded_at: input.consent ? now : null,
        consent_scope: input.consent?.scope ?? null,
        uploaded_by: input.uploadedBy,
        created_at: now,
        updated_at: now,
      })
      .returning([...ITEM_COLUMNS])
      .executeTakeFirstOrThrow()) as Row;
    return { item: toMediaItem(row), duplicate: false };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const raced = await findMediaBySha(db, input.brandId, input.sha256);
    if (!raced) throw error;
    return { item: raced, duplicate: true };
  }
}

export async function getMediaItem(db: Db, id: string): Promise<MediaItem | null> {
  const row = await itemRow(db, id);
  return row ? toMediaItem(row) : null;
}

export async function getMediaFiles(db: Db, id: string): Promise<MediaFiles | null> {
  const row = await itemRow(db, id);
  return row
    ? { item: toMediaItem(row), storageKey: row.storage_key, thumbKey: row.thumb_key }
    : null;
}

export async function listMedia(
  db: Db,
  brandId: string,
  filters: Partial<MediaListFilters> = {},
): Promise<{ items: MediaItem[]; total: number; limit: number; offset: number }> {
  const q: MediaListFilters = { ...mediaListQuerySchema.parse({}), ...filters };
  const words = queryStems(q.q ?? '');
  let base = db.selectFrom('media_items').where('brand_id', '=', brandId);
  if (!q.includeDeleted) base = base.where('deleted_at', 'is', null);
  if (q.kind) base = base.where('kind', '=', q.kind);
  if (q.source) base = base.where('source', '=', q.source);
  if (q.usable !== undefined) base = base.where('usable', '=', q.usable);
  if (q.tag) base = base.where(sql<boolean>`${q.tag} = any(tags)`);
  if (words.length > 0) {
    base = base.where(sql<boolean>`search @@ to_tsquery('simple', ${tsQuery(words)})`);
  }
  const [rows, count] = await Promise.all([
    base
      .select([...ITEM_COLUMNS])
      .orderBy('created_at', 'desc')
      .orderBy('id')
      .limit(q.limit)
      .offset(q.offset)
      .execute() as Promise<Row[]>,
    base.select((eb) => eb.fn.countAll<string>().as('n')).executeTakeFirstOrThrow(),
  ]);
  return { items: rows.map(toMediaItem), total: Number(count.n), limit: q.limit, offset: q.offset };
}

/** The latest version of each post that uses the item, with the post's status. */
async function postsUsing(db: Db, mediaId: string) {
  return db
    .selectFrom('media_usages as u')
    .innerJoin('posts as p', 'p.id', 'u.post_id')
    .select(['p.id', 'p.status'])
    .where('u.media_id', '=', mediaId)
    .where(
      'u.post_version_id',
      '=',
      sql<string>`(select v.id from post_versions v where v.post_id = p.id
        order by v.version_number desc limit 1)`,
    )
    .distinct()
    .execute();
}

/**
 * Edits tags, description, alt text, whether people are visible and their consent. Consent is
 * recorded with the server's time; marking an item as showing no people clears it. When the
 * item can no longer be used, the approved and scheduled posts using it go back to draft (the
 * trigger of migration 0005); their ids are returned.
 */
export async function updateMediaItem(
  db: Db,
  id: string,
  input: UpdateMediaInput,
  now: Date = new Date(),
): Promise<{ item: MediaItem; postsSentBackToDraft: string[] }> {
  const patch = updateMediaSchema.parse(input);
  return db.transaction().execute(async (trx) => {
    const current = (await trx
      .selectFrom('media_items')
      .select([...ITEM_COLUMNS])
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst()) as Row | undefined;
    if (!current) throw notFound('media item', id);
    if (current.deleted_at) throw new StoreError('conflict', `media item ${id} was deleted`);

    const peopleVisible = patch.peopleVisible ?? current.people_visible;
    let consent: { by: string | null; at: Date | null; scope: string | null } = {
      by: current.consent_recorded_by,
      at: current.consent_recorded_at,
      scope: current.consent_scope,
    };
    if (patch.consent === null || !peopleVisible) consent = { by: null, at: null, scope: null };
    if (patch.consent) {
      if (!peopleVisible) {
        throw new StoreError('invalid', 'consent is recorded only for an item with people visible');
      }
      consent = { by: patch.consent.recordedBy, at: now, scope: patch.consent.scope ?? null };
    }
    const willBeUsable = !peopleVisible || consent.at !== null;
    const affected =
      current.usable && !willBeUsable
        ? (await postsUsing(trx, id))
            .filter((p) => p.status === 'approved' || p.status === 'scheduled')
            .map((p) => p.id)
        : [];

    const row = (await trx
      .updateTable('media_items')
      .set({
        ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
        ...(patch.description !== undefined ? { description: patch.description || null } : {}),
        ...(patch.alt !== undefined ? { alt: patch.alt || null } : {}),
        people_visible: peopleVisible,
        consent_recorded_by: consent.by,
        consent_recorded_at: consent.at,
        consent_scope: consent.scope,
        updated_at: now,
      })
      .where('id', '=', id)
      .returning([...ITEM_COLUMNS])
      .executeTakeFirstOrThrow()) as Row;
    return { item: toMediaItem(row), postsSentBackToDraft: affected };
  });
}

/** Soft-deletes an item; refused while a scheduled or published post uses it. */
export async function softDeleteMediaItem(
  db: Db,
  id: string,
  now: Date = new Date(),
): Promise<MediaItem> {
  return db.transaction().execute(async (trx) => {
    const current = await trx
      .selectFrom('media_items')
      .select(['id', 'deleted_at'])
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!current) throw notFound('media item', id);
    const blocking = (await postsUsing(trx, id)).filter(
      (p) => p.status === 'scheduled' || p.status === 'published',
    );
    if (blocking.length > 0) {
      throw new StoreError(
        'conflict',
        `media item ${id} is used by ${blocking.length} scheduled or published post(s): ` +
          blocking.map((p) => p.id).join(', '),
      );
    }
    const row = (await trx
      .updateTable('media_items')
      .set({ deleted_at: current.deleted_at ?? now, updated_at: now })
      .where('id', '=', id)
      .returning([...ITEM_COLUMNS])
      .executeTakeFirstOrThrow()) as Row;
    return toMediaItem(row);
  });
}

// --- Library search ------------------------------------------------------------------

/** Words that say nothing about a picture, in the languages brands write in most. */
const STOPWORDS = new Set(
  (
    'a an and are as at be by for from in into is it of on or the this that to with ' +
    'el la los las un una unos unas y o de del al en con por para que se su sus es'
  ).split(' '),
);

const tokens = (text: string) =>
  text
    .toLocaleLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/** A word's search stem: plural `-s` dropped, so `pipes` finds `pipe` and `pipes`. */
const stem = (word: string) => (word.length > 4 && word.endsWith('s') ? word.slice(0, -1) : word);

/** The distinct stems of a query, stopwords and one-letter words left out (at most 12). */
export function queryStems(query: string): string[] {
  const out: string[] = [];
  for (const word of tokens(query)) {
    if (word.length < 2 || STOPWORDS.has(word)) continue;
    const s = stem(word);
    if (!out.includes(s)) out.push(s);
  }
  return out.slice(0, 12);
}

/** `pipe:* | sink:*`. Stems hold letters and digits only, so nothing in them is an operator. */
const tsQuery = (stems: readonly string[]) => stems.map((s) => `${s}:*`).join(' | ');

export interface LibraryScore {
  /** 0 to 1: each query word found in a tag counts 1, found only in the text 0.6. */
  score: number;
  tagHits: number;
  textHits: number;
}

/** How well an item matches the query's stems. Pure: the same item and query, the same score. */
export function scoreItem(
  stems: readonly string[],
  item: Pick<MediaItem, 'tags' | 'description' | 'alt'>,
): LibraryScore {
  if (stems.length === 0) return { score: 0, tagHits: 0, textHits: 0 };
  const tagTokens = item.tags.flatMap(tokens);
  const textTokens = tokens(`${item.description ?? ''} ${item.alt ?? ''}`);
  let tagHits = 0;
  let textHits = 0;
  for (const s of stems) {
    if (tagTokens.some((t) => t.startsWith(s))) tagHits += 1;
    else if (textTokens.some((t) => t.startsWith(s))) textHits += 1;
  }
  const score = Math.round(((tagHits + 0.6 * textHits) / stems.length) * 1000) / 1000;
  return { score, tagHits, textHits };
}

export const DEFAULT_REUSE_DAYS = 21;

export interface LibrarySearchOptions {
  kind?: MediaKind;
  limit?: number;
  /** Items used by a post in this many days (before or after now) are left out. */
  reuseDays?: number;
  now?: Date;
  /** Items already chosen for other slots of the same draft. */
  excludeIds?: readonly string[];
  /** The topic being drafted: its own posts may share an item across platforms. */
  topicId?: string | null;
}

export interface LibraryCandidate extends LibraryScore {
  item: MediaItem;
}

/**
 * The library items that match `query`, best first, for the drafter. Postgres full-text search
 * (`simple` configuration, prefix match on each stem) and tag overlap find the candidates;
 * `scoreItem` ranks them. Items that cannot be used (people without consent, deleted) and
 * items used by another topic's post within `reuseDays` days are left out, so the same photo
 * does not come back every week. A post counts from its publication, else its schedule, else
 * its latest version's date, and rejected posts do not count.
 */
export async function searchLibrary(
  db: Db,
  brandId: string,
  query: string,
  options: LibrarySearchOptions = {},
): Promise<LibraryCandidate[]> {
  const stems = queryStems(query);
  if (stems.length === 0) return [];
  const now = options.now ?? new Date();
  const reuseDays = options.reuseDays ?? DEFAULT_REUSE_DAYS;
  const from = new Date(now.getTime() - reuseDays * 86_400_000);
  const to = new Date(now.getTime() + reuseDays * 86_400_000);
  let q = db
    .selectFrom('media_items as m')
    .select(ITEM_COLUMNS.map((c) => `m.${c}` as const))
    .where('m.brand_id', '=', brandId)
    .where('m.usable', '=', true)
    .where(
      sql<boolean>`(m.search @@ to_tsquery('simple', ${tsQuery(stems)})
        or m.tags && ${sql.val(stems)}::text[])`,
    );
  if (options.kind) q = q.where('m.kind', '=', options.kind);
  if (options.excludeIds && options.excludeIds.length > 0) {
    q = q.where('m.id', 'not in', [...options.excludeIds]);
  }
  if (reuseDays > 0) {
    q = q.where(
      sql<boolean>`not exists (
        select 1 from media_usages u
          join posts p on p.id = u.post_id
          join post_versions v on v.id = u.post_version_id
        where u.media_id = m.id
          and p.status <> 'rejected'
          and v.version_number = (select max(version_number) from post_versions where post_id = p.id)
          and (${options.topicId ?? null}::uuid is null or p.topic_id is distinct from ${options.topicId ?? null}::uuid)
          and coalesce(p.published_at, p.scheduled_at, v.created_at) between ${from} and ${to}
      )`,
    );
  }
  const rows = (await q.orderBy('m.created_at', 'desc').limit(200).execute()) as Row[];
  return rows
    .map((row) => {
      const item = toMediaItem(row);
      return { item, ...scoreItem(stems, item) };
    })
    .filter((c) => c.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.tagHits - a.tagHits ||
        b.item.createdAt.localeCompare(a.item.createdAt) ||
        a.item.id.localeCompare(b.item.id),
    )
    .slice(0, options.limit ?? 10);
}

import type { Readable } from 'node:stream';
import type { Kysely } from 'kysely';
import type {
  MediaItem,
  MediaListFilters,
  MediaListResponse,
  UpdateMediaInput,
  UpdateMediaResponse,
  UploadMediaFields,
  UploadMediaResponse,
} from '@social-autopilot/core';
import { uploadMediaFieldsSchema } from '@social-autopilot/core';
import type { Database } from '../db/types.js';
import {
  findMediaBySha,
  getMediaFiles,
  getMediaItem,
  insertMediaItem,
  listMedia,
  notFound,
  softDeleteMediaItem,
  updateMediaItem,
} from '../store/index.js';
import type { UploadLimits } from './process.js';
import { DEFAULT_UPLOAD_LIMITS, processUpload } from './process.js';
import type { MediaStore } from './store.js';

/**
 * The media library as the HTTP API uses it: uploads (checked, cleaned, stored by content
 * address, deduplicated per brand), the item rows, and the stored files.
 */
export interface MediaLibrary {
  readonly limits: UploadLimits;
  upload(brandId: string, file: Buffer, fields: UploadMediaFields): Promise<UploadMediaResponse>;
  list(brandId: string, query: Partial<MediaListFilters>): Promise<MediaListResponse>;
  get(id: string): Promise<MediaItem | null>;
  update(id: string, input: UpdateMediaInput): Promise<UpdateMediaResponse>;
  remove(id: string): Promise<MediaItem>;
  /** The item's file or thumbnail; null when there is none or the item was deleted. */
  open(id: string, which: 'file' | 'thumb', range?: ByteRange): Promise<OpenedMedia | null>;
}

export interface ByteRange {
  start: number;
  /** Inclusive; open-ended when undefined. */
  end?: number;
}

export interface OpenedMedia {
  item: MediaItem;
  body: Readable;
  contentType: string;
  /** Size of the whole file, when the store knows it. */
  size: number | null;
  /** The range actually returned, when one was asked for and the size is known. */
  range: { start: number; end: number } | null;
  filename: string;
}

const EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
};

export function createMediaLibrary(options: {
  db: Kysely<Database>;
  store: MediaStore;
  limits?: UploadLimits;
  now?: () => Date;
}): MediaLibrary {
  const { db, store } = options;
  const limits = options.limits ?? DEFAULT_UPLOAD_LIMITS;
  const now = options.now ?? (() => new Date());

  return {
    limits,
    async upload(brandId, file, rawFields) {
      const fields = uploadMediaFieldsSchema.parse(rawFields);
      const processed = await processUpload(file, limits);
      const existing = await findMediaBySha(db, brandId, processed.originalSha256);
      if (existing) return { item: existing, duplicate: true };

      const storageKey = `${brandId}/${processed.storedSha256}.${processed.ext}`;
      const thumbKey = processed.thumbnail
        ? `${brandId}/thumbs/${processed.storedSha256}.webp`
        : null;
      await store.put(storageKey, processed.bytes, processed.mime);
      if (thumbKey && processed.thumbnail)
        await store.put(thumbKey, processed.thumbnail, 'image/webp');

      return insertMediaItem(db, {
        brandId,
        kind: processed.kind,
        mime: processed.mime,
        sizeBytes: processed.bytes.length,
        width: processed.width,
        height: processed.height,
        durationSeconds: processed.durationSeconds,
        sha256: processed.originalSha256,
        storageKey,
        thumbKey,
        tags: fields.tags,
        description: fields.description ?? null,
        alt: fields.alt ?? null,
        source: fields.source,
        aiProvider: fields.aiProvider ?? null,
        aiModel: fields.aiModel ?? null,
        peopleVisible: fields.peopleVisible,
        consent: fields.consentRecordedBy
          ? { recordedBy: fields.consentRecordedBy, scope: fields.consentScope ?? null }
          : null,
        uploadedBy: fields.uploadedBy,
        now: now(),
      });
    },
    list: (brandId, query) => listMedia(db, brandId, query),
    get: (id) => getMediaItem(db, id),
    update: (id, input) => updateMediaItem(db, id, input, now()),
    async remove(id) {
      const item = await getMediaItem(db, id);
      if (!item) throw notFound('media item', id);
      return softDeleteMediaItem(db, id, now());
    },
    async open(id, which, range) {
      const files = await getMediaFiles(db, id);
      if (!files || files.item.deletedAt) return null;
      const key = which === 'file' ? files.storageKey : files.thumbKey;
      if (!key) return null;
      const stored = await store.get(key, range);
      if (!stored) return null;
      const contentType = which === 'file' ? files.item.mime : 'image/webp';
      return {
        item: files.item,
        body: stored.body,
        contentType,
        size: stored.size,
        range: stored.range ?? null,
        filename: `${files.item.id}${which === 'thumb' ? '-thumb' : ''}.${
          which === 'file' ? (EXT[files.item.mime] ?? 'bin') : 'webp'
        }`,
      };
    },
  };
}

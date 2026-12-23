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
  /** The whole file of a usable item, as bytes (for rendering); null when it cannot be used. */
  read(id: string): Promise<{ item: MediaItem; bytes: Buffer } | null>;
  /**
   * Saves a generated picture or clip as an `ai_generated` item with its provider and model,
   * through the same checks and re-encoding as an upload. Generated media never shows real,
   * identifiable people (the renderer refuses such prompts), so no consent is involved.
   */
  addGenerated(brandId: string, file: Buffer, info: GeneratedInfo): Promise<MediaItem>;
}

export interface GeneratedInfo {
  provider: string;
  model: string;
  alt: string | null;
  /** The prompt, kept as the item's description so the library can find it again. */
  prompt: string;
  /** Who made it: the step that called the model. */
  createdBy: string;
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

  const library: MediaLibrary = {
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
    async addGenerated(brandId, file, info) {
      const { item } = await library.upload(brandId, file, {
        uploadedBy: info.createdBy,
        tags: ['ai-generated'],
        description: info.prompt.slice(0, 2000),
        alt: info.alt ? info.alt.slice(0, 500) : null,
        source: 'ai_generated',
        aiProvider: info.provider.slice(0, 100),
        aiModel: info.model.slice(0, 200),
        peopleVisible: false,
      });
      return item;
    },
    async read(id) {
      const files = await getMediaFiles(db, id);
      if (!files || !files.item.usable) return null;
      const stored = await store.get(files.storageKey);
      if (!stored) return null;
      const chunks: Buffer[] = [];
      for await (const chunk of stored.body) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
      }
      return { item: files.item, bytes: Buffer.concat(chunks) };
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
  return library;
}

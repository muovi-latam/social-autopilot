import multipart from '@fastify/multipart';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type {
  MediaItem,
  MediaListFilters,
  MediaListResponse,
  PostDetail,
  UpdateMediaResponse,
  UploadMediaResponse,
} from '@social-autopilot/core';
import {
  mediaListQuerySchema,
  swapSlotBodySchema,
  updateMediaSchema,
} from '@social-autopilot/core';
import { StoreError } from '../store/errors.js';
import type { ByteRange, OpenedMedia } from './library.js';

/** What the media routes need; repository.ts builds it from the library and the drafter. */
export interface MediaRoutesDeps {
  /** Upload size caps, in bytes. */
  maxImageBytes: number;
  maxVideoBytes: number;
  upload(
    brandId: string,
    file: Buffer,
    fields: Record<string, unknown>,
  ): Promise<UploadMediaResponse>;
  list(brandId: string, query: MediaListFilters): Promise<MediaListResponse>;
  get(id: string): Promise<MediaItem | null>;
  open(id: string, which: 'file' | 'thumb', range?: ByteRange): Promise<OpenedMedia | null>;
  update(id: string, body: z.output<typeof updateMediaSchema>): Promise<UpdateMediaResponse>;
  remove(id: string): Promise<MediaItem>;
  swapSlot(postId: string, body: z.output<typeof swapSlotBodySchema>): Promise<PostDetail>;
}

const idParamsSchema = z.object({ id: z.string().uuid() });

/** Multipart form fields as the upload schema reads them: booleans and the tag list. */
function formFields(raw: Map<string, string[]>): Record<string, unknown> {
  const one = (name: string) => raw.get(name)?.at(-1);
  const bool = (name: string) => {
    const value = one(name)?.trim().toLowerCase();
    if (value === undefined || value === '') return undefined;
    return value === 'true' || value === '1' || value === 'on' || value === 'yes';
  };
  const text = (name: string) => {
    const value = one(name);
    return value === undefined || value.trim() === '' ? undefined : value;
  };
  const tags = (raw.get('tags') ?? []).flatMap((v) => v.split(','));
  return {
    uploadedBy: one('uploadedBy'),
    tags,
    description: text('description'),
    alt: text('alt'),
    source: text('source'),
    aiProvider: text('aiProvider'),
    aiModel: text('aiModel'),
    peopleVisible: bool('peopleVisible'),
    consentRecordedBy: text('consentRecordedBy'),
    consentScope: text('consentScope'),
  };
}

/** `bytes=0-99` or `bytes=100-`; one range only (what video players ask for). */
export function parseRange(header: string | undefined, size: number): ByteRange | 'invalid' | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === '' && match[2] === '')) return 'invalid';
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (suffix === 0) return 'invalid';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (start >= size || end < start) return 'invalid';
  return { start, end };
}

/**
 * Files are served with their stored type only, never sniffed by the browser (`nosniff`),
 * shown inline, and locked down if opened on their own (a CSP with `sandbox`). Paths come from
 * the database row, never from the request, so nothing outside the library can be asked for
 * and there is no directory listing.
 */
export async function sendFile(
  reply: FastifyReply,
  opened: Pick<OpenedMedia, 'body' | 'contentType' | 'size' | 'range' | 'filename'> | null,
  status: { range: boolean },
) {
  if (!opened) throw new StoreError('not_found', 'file not found');
  reply
    .header('content-type', opened.contentType)
    .header('x-content-type-options', 'nosniff')
    .header('content-disposition', `inline; filename="${opened.filename}"`)
    .header(
      'content-security-policy',
      "default-src 'none'; img-src 'self'; media-src 'self'; sandbox",
    )
    .header('cross-origin-resource-policy', 'same-origin')
    .header('cache-control', 'private, max-age=3600')
    .header('accept-ranges', 'bytes');
  if (opened.range && opened.size !== null && status.range) {
    reply
      .code(206)
      .header('content-range', `bytes ${opened.range.start}-${opened.range.end}/${opened.size}`)
      .header('content-length', String(opened.range.end - opened.range.start + 1));
  } else if (opened.size !== null) {
    reply.header('content-length', String(opened.size));
  }
  return reply.send(opened.body);
}

export async function registerMediaRoutes(
  app: FastifyInstance,
  deps: MediaRoutesDeps,
  brandIdOf: (query: unknown) => string,
): Promise<void> {
  await app.register(multipart, {
    limits: {
      fileSize: Math.max(deps.maxImageBytes, deps.maxVideoBytes),
      files: 1,
      fields: 20,
      fieldSize: 8 * 1024,
      parts: 22,
    },
  });

  /**
   * Upload one file (`file`) with its fields (`uploadedBy`, `tags`, `alt`, `description`,
   * `source`, `peopleVisible`, `consentRecordedBy`, `consentScope`, `aiProvider`, `aiModel`).
   * 201 with the new item; 200 with `duplicate: true` when the brand already has the file.
   */
  app.post('/media', async (request, reply) => {
    if (!request.isMultipart()) {
      throw new StoreError('invalid', 'send the file as multipart/form-data');
    }
    const brandId = brandIdOf(request.query);
    const fields = new Map<string, string[]>();
    let file: Buffer | null = null;
    for await (const part of request.parts()) {
      if (part.type === 'file') {
        if (part.fieldname !== 'file' || file) {
          await part.toBuffer().catch(() => undefined);
          throw new StoreError('invalid', 'send exactly one file, in the field "file"');
        }
        file = await part.toBuffer();
      } else if (typeof part.value === 'string') {
        fields.set(part.fieldname, [...(fields.get(part.fieldname) ?? []), part.value]);
      }
    }
    if (!file || file.length === 0) throw new StoreError('invalid', 'no file in the field "file"');
    const result = await deps.upload(brandId, file, formFields(fields));
    return reply.code(result.duplicate ? 200 : 201).send(result);
  });

  app.get('/media', async (request) => {
    const query = mediaListQuerySchema.parse(request.query ?? {});
    return deps.list(brandIdOf(request.query), query);
  });

  app.get('/media/:id', async (request) => {
    const { id } = idParamsSchema.parse(request.params);
    const item = await deps.get(id);
    if (!item) throw new StoreError('not_found', `media item ${id} not found`);
    return item;
  });

  app.get('/media/:id/file', async (request, reply) => {
    const { id } = idParamsSchema.parse(request.params);
    const item = await deps.get(id);
    if (!item || item.deletedAt) throw new StoreError('not_found', `media item ${id} not found`);
    const range = parseRange(request.headers.range, item.sizeBytes);
    if (range === 'invalid') {
      return reply.code(416).header('content-range', `bytes */${item.sizeBytes}`).send();
    }
    return sendFile(reply, await deps.open(id, 'file', range ?? undefined), { range: !!range });
  });

  app.get('/media/:id/thumb', async (request, reply) => {
    const { id } = idParamsSchema.parse(request.params);
    return sendFile(reply, await deps.open(id, 'thumb'), { range: false });
  });

  app.patch('/media/:id', async (request) => {
    const { id } = idParamsSchema.parse(request.params);
    return deps.update(id, updateMediaSchema.parse(request.body ?? {}));
  });

  /** Soft delete; 409 while a scheduled or published post uses the item. */
  app.delete('/media/:id', async (request) => {
    const { id } = idParamsSchema.parse(request.params);
    return { item: await deps.remove(id) };
  });

  /** Put a library item in one slot of the post's latest version: a new version, no model call. */
  app.post('/posts/:id/media', async (request) => {
    const { id } = idParamsSchema.parse(request.params);
    return { post: await deps.swapSlot(id, swapSlotBodySchema.parse(request.body ?? {})) };
  });
}

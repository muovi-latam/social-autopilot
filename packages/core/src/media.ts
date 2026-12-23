import { z } from 'zod';

/**
 * The media library (issue #27): the brand's own photos and clips, tagged, with the consent of
 * the people in them. The drafter prefers them to generated pictures; generated ones are always
 * marked `ai_generated` and carry the AI disclosure when used. Plain data, no I/O.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime({ offset: true });
const actor = z.string().trim().min(1, 'required').max(200);

export const mediaKindSchema = z.enum(['image', 'video']);
export type MediaKind = z.infer<typeof mediaKindSchema>;

/** What is stored: images are re-encoded (HEIC becomes JPEG), videos keep their container. */
export const mediaMimeSchema = z.enum([
  'image/jpeg',
  'image/png',
  'image/webp',
  'video/mp4',
  'video/quicktime',
]);
export type MediaMime = z.infer<typeof mediaMimeSchema>;

/**
 * Where an item comes from. `own`: the business's own photo or clip. `stock_licensed`: bought
 * or licensed stock. `ai_generated`: made by a model; it always names the provider and model,
 * and a post that uses it needs the brand's AI disclosure.
 */
export const mediaItemSourceSchema = z.enum(['own', 'stock_licensed', 'ai_generated']);
export type MediaItemSource = z.infer<typeof mediaItemSourceSchema>;

export const mediaConsentSchema = z.object({
  /** Who recorded that the people shown agreed (a person's name or e-mail). */
  recordedBy: z.string(),
  recordedAt: timestamp,
  /** What they agreed to ("social posts, 2026", "Instagram only"…). */
  scope: z.string().nullable(),
});
export type MediaConsent = z.infer<typeof mediaConsentSchema>;

export const mediaItemSchema = z.object({
  id: uuid,
  brandId: uuid,
  kind: mediaKindSchema,
  mime: mediaMimeSchema,
  sizeBytes: z.number().int().positive(),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  durationSeconds: z.number().nonnegative().nullable(),
  /** SHA-256 of the file as uploaded: the same file is stored once per brand. */
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** Lower-case free text. */
  tags: z.array(z.string()),
  /** What the picture shows, for search. */
  description: z.string().nullable(),
  /** Alt text used when the item goes into a post. */
  alt: z.string().nullable(),
  source: mediaItemSourceSchema,
  aiProvider: z.string().nullable(),
  aiModel: z.string().nullable(),
  peopleVisible: z.boolean(),
  /** Required before an item showing people can go into a post. */
  consent: mediaConsentSchema.nullable(),
  /** Not deleted, and either no people visible or their consent recorded. */
  usable: z.boolean(),
  hasThumbnail: z.boolean(),
  uploadedBy: z.string(),
  createdAt: timestamp,
  updatedAt: timestamp,
  deletedAt: timestamp.nullable(),
});
export type MediaItem = z.infer<typeof mediaItemSchema>;

/** Lower-cased, trimmed, inner spaces collapsed, empty and repeated tags dropped. */
export function normaliseTags(tags: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of tags) {
    const tag = raw.trim().toLocaleLowerCase().replace(/\s+/gu, ' ');
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out;
}

const tagList = z
  .array(z.string().trim().max(60, 'a tag has at most 60 characters'))
  .max(40, 'at most 40 tags')
  .transform(normaliseTags);

/** The fields an upload carries next to the file (multipart form fields). */
export const uploadMediaFieldsSchema = z
  .object({
    uploadedBy: actor,
    tags: tagList.default([]),
    description: z.string().trim().max(2000).nullish(),
    alt: z.string().trim().max(500).nullish(),
    source: mediaItemSourceSchema.default('own'),
    aiProvider: z.string().trim().min(1).max(100).nullish(),
    aiModel: z.string().trim().min(1).max(200).nullish(),
    peopleVisible: z.boolean().default(false),
    /** Who records the consent at upload time, when people are visible and they agreed. */
    consentRecordedBy: actor.nullish(),
    consentScope: z.string().trim().max(500).nullish(),
  })
  .superRefine((v, ctx) => {
    if (v.source === 'ai_generated' && (!v.aiProvider || !v.aiModel)) {
      ctx.addIssue({
        code: 'custom',
        path: ['aiProvider'],
        message: 'an AI-generated item names its provider and model',
      });
    }
    if (v.source !== 'ai_generated' && (v.aiProvider || v.aiModel)) {
      ctx.addIssue({
        code: 'custom',
        path: ['source'],
        message: 'only an ai_generated item has a provider and model',
      });
    }
    if (v.consentRecordedBy && !v.peopleVisible) {
      ctx.addIssue({
        code: 'custom',
        path: ['consentRecordedBy'],
        message: 'consent is recorded only for an item with people visible',
      });
    }
  });
export type UploadMediaFields = z.input<typeof uploadMediaFieldsSchema>;

/** `PATCH /media/:id`. The source, the file and the AI provenance never change. */
export const updateMediaSchema = z
  .object({
    tags: tagList.optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    alt: z.string().trim().max(500).nullable().optional(),
    peopleVisible: z.boolean().optional(),
    /** Record consent (recordedAt is set by the server), or `null` to withdraw it. */
    consent: z
      .object({ recordedBy: actor, scope: z.string().trim().max(500).nullish() })
      .strict()
      .nullable()
      .optional(),
  })
  .strict();
export type UpdateMediaInput = z.input<typeof updateMediaSchema>;

const booleanQuery = z.enum(['true', 'false']).transform((v) => v === 'true');

/** `GET /media` filters and pagination. */
export const mediaListQuerySchema = z.object({
  brandId: uuid.optional(),
  /** Words to look for in tags, description and alt text. */
  q: z.string().trim().max(200).optional(),
  tag: z.string().trim().toLowerCase().max(60).optional(),
  kind: mediaKindSchema.optional(),
  source: mediaItemSourceSchema.optional(),
  /** Only items that can go into a post now. */
  usable: booleanQuery.optional(),
  includeDeleted: booleanQuery.default(false),
  limit: z.coerce.number().int().min(1).max(100).default(48),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
export type MediaListQuery = z.input<typeof mediaListQuerySchema>;
export type MediaListFilters = z.output<typeof mediaListQuerySchema>;

export const mediaListResponseSchema = z.object({
  items: z.array(mediaItemSchema),
  total: z.number().int().nonnegative(),
  limit: z.number().int(),
  offset: z.number().int(),
});
export type MediaListResponse = z.infer<typeof mediaListResponseSchema>;

export const uploadMediaResponseSchema = z.object({
  item: mediaItemSchema,
  /** The brand already had this file: the existing item is returned and nothing is stored. */
  duplicate: z.boolean(),
});
export type UploadMediaResponse = z.infer<typeof uploadMediaResponseSchema>;

export const updateMediaResponseSchema = z.object({
  item: mediaItemSchema,
  /**
   * Approved or scheduled posts whose latest version uses this item and that went back to
   * draft because the item can no longer be used (consent withdrawn).
   */
  postsSentBackToDraft: z.array(uuid),
});
export type UpdateMediaResponse = z.infer<typeof updateMediaResponseSchema>;

/** `POST /posts/:id/media`: put a library item in one slot of the latest version's media plan. */
export const swapSlotBodySchema = z
  .object({
    /** The slot's position in the media plan. */
    slotIndex: z.number().int().min(0).max(49),
    mediaId: uuid,
    /** Who asked; recorded as the new version's author. */
    requestedBy: actor,
  })
  .strict();
export type SwapSlotBody = z.input<typeof swapSlotBodySchema>;

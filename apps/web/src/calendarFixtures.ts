import type {
  CalendarEntry,
  Platform,
  PostDetail,
  PostFormat,
  PostStatus,
  RenderSet,
} from '@social-autopilot/core';
import { calendarCoverOf, calendarEntrySchema, postDetailSchema } from '@social-autopilot/core';

/**
 * Calendar entries and post details for the calendar's tests (no network): a fictional brand's
 * posts, parsed with the API's own schemas so they keep the real shape.
 */

const BRAND = '00000000-0000-4000-8000-000000000001';
const at = '2026-12-01T09:00:00.000Z';
let counter = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++counter).padStart(12, '0')}`;

export interface EntryOptions {
  id?: string;
  platform?: Platform;
  format?: PostFormat;
  status?: PostStatus;
  topicId?: string | null;
  scheduledAt?: string | null;
  publishedAt?: string | null;
  plannedFor?: string | null;
  excerpt?: string;
  versionId?: string;
}

export function entry(options: EntryOptions = {}): CalendarEntry {
  return calendarEntrySchema.parse({
    post: {
      id: options.id ?? uuid(),
      brandId: BRAND,
      topicId: options.topicId === undefined ? uuid() : options.topicId,
      platform: options.platform ?? 'instagram',
      format: options.format ?? 'carousel',
      status: options.status ?? 'draft',
      publishMode: 'manual',
      scheduledAt: options.scheduledAt ?? null,
      publishedAt: options.publishedAt ?? null,
      createdAt: at,
    },
    topicTitle: 'Three ways to keep a sourdough starter alive',
    plannedFor: options.plannedFor ?? null,
    latestVersionId: options.versionId ?? uuid(),
    versionNumber: 1,
    excerpt: options.excerpt ?? 'Feed it, keep it cool, use it often.',
    qualityScore: null,
    blockingCount: 0,
    publication: null,
  });
}

export interface DetailOptions {
  /** The render of the latest version: `null` for none. */
  render?: {
    status: RenderSet['status'];
    files?: { kind: 'image' | 'video'; index: number }[];
  } | null;
  /** A template in the media plan (false: a text post). */
  templated?: boolean;
  text?: string;
}

export function detail(of: CalendarEntry, options: DetailOptions = {}): PostDetail {
  const versionId = of.latestVersionId ?? uuid();
  const setId = uuid();
  const render = options.render === undefined ? null : options.render;
  return postDetailSchema.parse({
    ...of.post,
    externalId: null,
    signalIds: [],
    versions: [
      {
        id: versionId,
        postId: of.post.id,
        versionNumber: 1,
        content: {
          text: options.text ?? 'Feed it, keep it cool, use it often. #sourdough',
          mediaPlan:
            options.templated === false
              ? undefined
              : {
                  templateId: 'tip-carousel',
                  slots: [{ slot: 'cover', source: 'none', alt: 'A jar of starter' }],
                },
        },
        templateId: options.templated === false ? null : 'tip-carousel',
        createdBy: 'drafter',
        instruction: null,
        createdAt: at,
        approvals: [],
      },
    ],
    renders: render
      ? [
          {
            id: setId,
            postId: of.post.id,
            postVersionId: versionId,
            trigger: 'version',
            status: render.status,
            reason: null,
            requestedBy: null,
            slots: [],
            checks: [],
            aiBadge: false,
            voice: false,
            files: (render.files ?? []).map((f) => ({
              id: uuid(),
              renderSetId: setId,
              postVersionId: versionId,
              kind: f.kind,
              index: f.index,
              mime: f.kind === 'video' ? 'video/mp4' : 'image/png',
              width: 1080,
              height: 1350,
              durationSeconds: f.kind === 'video' ? 20 : null,
              sizeBytes: 1000,
              createdAt: at,
            })),
            queuedAt: at,
            startedAt: null,
            finishedAt: null,
          },
        ]
      : [],
  });
}

/** The entry with the cover the server computes from the post's detail (`/calendar`). */
export const covered = (of: CalendarEntry, d: PostDetail): CalendarEntry => ({
  ...of,
  cover: calendarCoverOf(d),
});

import type { Platform, PostContent, PostDetail, PostFormat } from '@social-autopilot/core';
import { postDetailSchema } from '@social-autopilot/core';

/** Fictional data only: the repository is public. */
export const POST_ID = '11111111-2222-4333-8444-555555555555';
export const VERSION_ID = '22222222-3333-4444-8555-666666666666';
const SET_ID = '33333333-4444-4555-8666-777777777777';
const NOW = '2026-01-12T09:00:00.000Z';

export const fileId = (i: number) => `44444444-5555-4666-8777-${String(i).padStart(12, '0')}`;

/** A post with one approved version and, when `files` is given, a finished render. */
export function postFixture(options: {
  platform: Platform;
  format?: PostFormat;
  content?: Partial<PostContent>;
  status?: PostDetail['status'];
  scheduledAt?: string | null;
  files?: { kind: 'image' | 'video'; index: number }[];
  approved?: boolean;
  aiBadge?: boolean;
}): PostDetail {
  const files = (options.files ?? []).map((f, i) => ({
    id: fileId(i + 1),
    renderSetId: SET_ID,
    postVersionId: VERSION_ID,
    kind: f.kind,
    index: f.index,
    mime: f.kind === 'video' ? 'video/mp4' : 'image/png',
    width: 1080,
    height: f.kind === 'video' ? 1920 : 1350,
    durationSeconds: f.kind === 'video' ? 30 : null,
    sizeBytes: 1000 + i,
    createdAt: NOW,
  }));
  return postDetailSchema.parse({
    id: POST_ID,
    brandId: '55555555-6666-4777-8888-999999999999',
    topicId: null,
    platform: options.platform,
    format: options.format ?? 'text',
    status: options.status ?? 'scheduled',
    publishMode: 'manual',
    scheduledAt:
      options.scheduledAt === undefined ? '2026-01-13T12:00:00.000Z' : options.scheduledAt,
    publishedAt: null,
    externalId: null,
    createdAt: NOW,
    signalIds: [],
    versions: [
      {
        id: VERSION_ID,
        postId: POST_ID,
        versionNumber: 2,
        content: { text: 'Wrap the pipes by outside walls.', media: [], ...options.content },
        templateId: null,
        createdBy: 'drafter',
        instruction: null,
        createdAt: NOW,
        approvals:
          options.approved === false
            ? []
            : [
                {
                  id: '66666666-7777-4888-8999-000000000000',
                  postId: POST_ID,
                  postVersionId: VERSION_ID,
                  approver: 'ana@example.com',
                  decision: 'approved',
                  note: null,
                  createdAt: NOW,
                },
              ],
      },
    ],
    renders:
      files.length > 0
        ? [
            {
              id: SET_ID,
              postId: POST_ID,
              postVersionId: VERSION_ID,
              trigger: 'version',
              status: 'done',
              reason: null,
              requestedBy: null,
              slots: [],
              checks: [],
              aiBadge: options.aiBadge ?? false,
              voice: false,
              files,
              queuedAt: NOW,
              startedAt: NOW,
              finishedAt: NOW,
            },
          ]
        : [],
  });
}

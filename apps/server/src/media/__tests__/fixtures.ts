import type { Kysely } from 'kysely';
import type { PostContent, ResolvedMedia } from '@social-autopilot/core';
import type { Database } from '../../db/types.js';
import type { NewMediaItem } from '../../store/index.js';
import { insertMediaItem } from '../../store/index.js';

/** Library rows for the database tests: fictional, no file behind them. */
let counter = 0;
export const fakeSha = () => {
  counter += 1;
  return counter.toString(16).padStart(64, '0');
};

export async function libraryItem(
  db: Kysely<Database>,
  brandId: string,
  overrides: Partial<NewMediaItem> = {},
) {
  const sha256 = overrides.sha256 ?? fakeSha();
  const { item } = await insertMediaItem(db, {
    brandId,
    kind: 'image',
    mime: 'image/jpeg',
    sizeBytes: 1234,
    width: 800,
    height: 600,
    durationSeconds: null,
    sha256,
    storageKey: `${brandId}/${sha256}.jpg`,
    thumbKey: null,
    tags: [],
    description: null,
    alt: null,
    source: 'own',
    aiProvider: null,
    aiModel: null,
    peopleVisible: false,
    consent: null,
    uploadedBy: 'ana@example.com',
    ...overrides,
  });
  return item;
}

/** A version's content with one `library` slot, filled with `mediaId` when given. */
export function contentWith(mediaId?: string, resolved: Partial<ResolvedMedia> = {}): PostContent {
  return {
    text: 'Wrap the pipes by outside walls before the cold snap.',
    media: [],
    mediaPlan: {
      templateId: 'single-headline',
      slots: [
        {
          slot: 'image',
          source: 'library',
          query: 'frozen pipe',
          prompt: null,
          alt: 'A pipe wrapped in foam',
          ...(mediaId
            ? {
                resolved: {
                  mediaId,
                  kind: 'image' as const,
                  source: 'own' as const,
                  score: 0.9,
                  chosenBy: 'drafter',
                  ...resolved,
                },
              }
            : {}),
        },
      ],
    },
  };
}

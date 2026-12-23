import { z } from 'zod';
import { defineSource, signalKindSchema } from '../contract.js';

/**
 * Team notes: things only people know (an event, a hire, a lesson learned).
 * The app's form and API (issue #6) store notes; the server passes the ones not yet
 * turned into signals as this plugin's config. The plugin only shapes them; the
 * safety wrapper still redacts secrets, e-mails and phone numbers from what was typed.
 */

export const teamNoteSchema = z
  .object({
    /** Stable id of the stored note; the signal's externalKey derives from it. */
    id: z.string().min(1).max(100),
    text: z.string().trim().min(1).max(2000),
    /** When it happened (or when it was written, if the person did not say). */
    observedAt: z.string().datetime({ offset: true }),
    kind: signalKindSchema.default('event'),
    url: z.string().url().optional(),
    tags: z.array(z.string().min(1).max(40)).max(10).default([]),
  })
  .strict();
export type TeamNote = z.output<typeof teamNoteSchema>;

export const manualConfigSchema = z
  .object({ notes: z.array(teamNoteSchema).max(200).default([]) })
  .strict();
export type ManualSourceConfig = z.output<typeof manualConfigSchema>;

export const manualSource = defineSource({
  id: 'manual',
  description: 'Notes the team adds by hand in the app.',
  configSchema: manualConfigSchema,
  secrets: [],
  // Notes are not filtered by the window: a person submitted each one on purpose.
  async collect({ config }) {
    return {
      signals: config.notes.map((note) => ({
        source: 'manual',
        externalKey: `manual:${note.id}`,
        kind: note.kind,
        summary: note.text,
        ...(note.url ? { sourceUrl: note.url } : {}),
        observedAt: note.observedAt,
        payload: { type: 'team_note', text: note.text, tags: note.tags },
      })),
      costs: [],
    };
  },
});

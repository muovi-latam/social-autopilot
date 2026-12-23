import type { Kysely, Selectable, Transaction } from 'kysely';
import type { NewNoteInput, TeamNoteRecord } from '@social-autopilot/core';
import { newNoteSchema } from '@social-autopilot/core';
import type { Database, TeamNotesTable } from '../db/types.js';
import { iso, isoOrNull } from './rows.js';

/**
 * Team notes (docs/how-it-works.md, "Team notes"): things only people know. A note waits here
 * until the next collection run, where the manual source turns it into a signal.
 */

type Db = Kysely<Database>;

const toNote = (row: Selectable<TeamNotesTable>): TeamNoteRecord => ({
  id: row.id,
  brandId: row.brand_id,
  text: row.text,
  observedAt: iso(row.observed_at),
  kind: row.kind,
  url: row.url,
  tags: Array.isArray(row.tags) ? (row.tags as string[]) : [],
  createdBy: row.created_by,
  signalId: row.signal_id,
  collectedAt: isoOrNull(row.collected_at),
  createdAt: iso(row.created_at),
});

export async function createNote(
  db: Db,
  brandId: string,
  input: NewNoteInput,
  now: Date = new Date(),
): Promise<TeamNoteRecord> {
  const data = newNoteSchema.parse(input);
  const row = await db
    .insertInto('team_notes')
    .values({
      brand_id: brandId,
      text: data.text,
      observed_at: data.observedAt ?? now,
      kind: data.kind,
      url: data.url ?? null,
      tags: JSON.stringify(data.tags),
      created_by: data.createdBy,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  return toNote(row);
}

/** Notes not yet turned into signals, oldest first. */
export async function listPendingNotes(
  db: Db,
  brandId: string,
  limit = 200,
): Promise<TeamNoteRecord[]> {
  const rows = await db
    .selectFrom('team_notes')
    .selectAll()
    .where('brand_id', '=', brandId)
    .where('collected_at', 'is', null)
    .orderBy('created_at')
    .limit(limit)
    .execute();
  return rows.map(toNote);
}

/** A brand's latest notes, newest first. */
export async function listNotes(db: Db, brandId: string, limit = 50): Promise<TeamNoteRecord[]> {
  const rows = await db
    .selectFrom('team_notes')
    .selectAll()
    .where('brand_id', '=', brandId)
    .orderBy('created_at', 'desc')
    .limit(limit)
    .execute();
  return rows.map(toNote);
}

/** Marks a note as turned into a signal. */
export async function markNoteCollected(
  db: Db | Transaction<Database>,
  noteId: string,
  signalId: string,
): Promise<void> {
  await db
    .updateTable('team_notes')
    .set({ signal_id: signalId, collected_at: new Date() })
    .where('id', '=', noteId)
    .where('collected_at', 'is', null)
    .execute();
}

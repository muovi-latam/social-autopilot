import type { Kysely } from 'kysely';
import type { Database } from '../db/types.js';

/** One source's collection run: what it stored, what it warned about, how it ended. */
export interface SourceRunRecord {
  brandId: string;
  sourceId: string;
  plugin: string;
  status: 'succeeded' | 'failed' | 'refused';
  windowStart: Date;
  windowEnd: Date;
  signalsCreated: number;
  signalsExisting: number;
  /** Warnings from runSource: codes and messages, never the redacted text. */
  warnings: { code: string; message: string; externalKey?: string }[];
  error: string | null;
  startedAt: Date;
}

export async function recordSourceRun(db: Kysely<Database>, run: SourceRunRecord): Promise<void> {
  await db
    .insertInto('source_runs')
    .values({
      brand_id: run.brandId,
      source_id: run.sourceId,
      plugin: run.plugin,
      status: run.status,
      window_start: run.windowStart,
      window_end: run.windowEnd,
      signals_created: run.signalsCreated,
      signals_existing: run.signalsExisting,
      warnings: JSON.stringify(run.warnings),
      error: run.error,
      started_at: run.startedAt,
    })
    .execute();
}

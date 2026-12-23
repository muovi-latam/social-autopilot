import type { Kysely } from 'kysely';
import type { SourcePlugin, SourceWarning } from '@social-autopilot/sources';
import type { ResearchItem, SignalInput } from '@social-autopilot/sources';
import {
  manualSource,
  researchSource,
  runSource,
  scanSecrets,
  toNewSignal,
  toRecordCost,
} from '@social-autopilot/sources';
import type { BudgetPolicy } from '../config.js';
import type { Database } from '../db/types.js';
import {
  insertSignal,
  listPendingNotes,
  markNoteCollected,
  recordCost,
  recordSourceRun,
  releaseReservation,
  reserveBudget,
} from '../store/index.js';
import type { ConfiguredSource } from './config.js';

/**
 * One collection run for a brand: every configured source, then the pending team notes, each
 * through runSource (secret scanner, PII guard, length caps), stored idempotently by external
 * key. Each source is gated by the budget's `collect` switch and cap before it runs, and what it
 * reports spending is recorded under `collect`. One source failing never stops the others.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
export const MANUAL_SOURCE_ID = 'team-notes';

export interface SourceRunSummary {
  sourceId: string;
  plugin: string;
  status: 'succeeded' | 'failed' | 'refused' | 'skipped';
  signalsCreated: number;
  signalsExisting: number;
  warnings: SourceWarning[];
  error: string | null;
}

export interface CollectOptions {
  db: Kysely<Database>;
  policy: BudgetPolicy;
  brandId: string;
  sources: readonly ConfiguredSource[];
  lookbackDays: number;
  env: Record<string, string | undefined>;
  now?: Date;
  /** Injected in tests so no source touches the network. */
  fetch?: typeof fetch;
  log?: (message: string) => void;
}

/** An error message safe to store: secrets scanned out, length capped. */
function safeMessage(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return scanSecrets(text).text.slice(0, 500);
}

export async function collectSources(options: CollectOptions): Promise<SourceRunSummary[]> {
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - options.lookbackDays * DAY_MS);
  const summaries: SourceRunSummary[] = [];
  for (const source of options.sources) {
    summaries.push(await collectOne(options, source, since, now));
  }
  summaries.push(await collectNotes(options, since, now));
  for (const s of summaries) {
    options.log?.(
      `collect ${s.sourceId}: ${s.status}, ${s.signalsCreated} new, ${s.signalsExisting} known` +
        (s.error ? ` (${s.error})` : ''),
    );
  }
  return summaries;
}

async function collectOne(
  options: CollectOptions,
  source: ConfiguredSource,
  since: Date,
  until: Date,
): Promise<SourceRunSummary> {
  if (source.problem || !source.plugin) {
    return record(options, source.id, source.pluginId, since, until, {
      status: 'failed',
      error: source.problem ?? `unknown plugin "${source.pluginId}"`,
    });
  }
  const secrets: Record<string, string | undefined> = {};
  for (const [name, variable] of Object.entries(source.secretsEnv)) {
    secrets[name] = options.env[variable];
  }
  return runAndStore(options, source.id, source.plugin, source.config, secrets, since, until);
}

async function collectNotes(
  options: CollectOptions,
  since: Date,
  until: Date,
): Promise<SourceRunSummary> {
  const pending = await listPendingNotes(options.db, options.brandId);
  if (pending.length === 0) {
    return {
      sourceId: MANUAL_SOURCE_ID,
      plugin: manualSource.id,
      status: 'skipped',
      signalsCreated: 0,
      signalsExisting: 0,
      warnings: [],
      error: null,
    };
  }
  const config = {
    notes: pending.map((note) => ({
      id: note.id,
      text: note.text,
      observedAt: note.observedAt,
      kind: note.kind,
      ...(note.url ? { url: note.url } : {}),
      tags: note.tags,
    })),
  };
  return runAndStore(
    options,
    MANUAL_SOURCE_ID,
    manualSource as SourcePlugin<unknown>,
    config,
    {},
    since,
    until,
    async (externalKey, signalId) => {
      const noteId = externalKey.startsWith('manual:') ? externalKey.slice(7) : null;
      if (noteId) await markNoteCollected(options.db, noteId, signalId);
    },
  );
}

export const RESEARCH_SOURCE_ID = 'assistant-research';

export interface ResearchStored {
  summary: SourceRunSummary;
  /** Each item's signal, in order; null for an item the safety layer refused. */
  signals: { id: string; created: boolean; summary: string; sourceUrl: string | null }[];
}

/**
 * Stores research the company's assistant did itself (issue #45) as signals, through runSource
 * with the `assistant` plugin: the secret scanner, the PII guard and the length caps apply as
 * for every source. Recorded as a source run of `assistant-research`. Not gated by the budget:
 * nothing is paid for, the assistant already did the reading.
 */
export async function storeResearch(
  options: Pick<CollectOptions, 'db' | 'policy' | 'brandId' | 'log'> & { now?: Date },
  items: readonly ResearchItem[],
): Promise<ResearchStored> {
  const until = options.now ?? new Date();
  const since = new Date(until.getTime() - DAY_MS);
  const stored: ResearchStored['signals'] = [];
  const summary = await runAndStore(
    { ...options, sources: [], lookbackDays: 1, env: {} },
    RESEARCH_SOURCE_ID,
    researchSource as SourcePlugin<unknown>,
    { items },
    {},
    since,
    until,
    async (_key, _id, signal, created) => {
      stored.push({
        id: _id,
        created,
        summary: signal.summary,
        sourceUrl: signal.sourceUrl ?? null,
      });
    },
    { gate: false },
  );
  return { summary, signals: stored };
}

/**
 * What a source would read now, without storing anything: the newest items first. Used to try a
 * source before (or after) adding it to sources.yaml.
 */
export async function previewSource(
  source: ConfiguredSource,
  options: {
    lookbackDays: number;
    env: Record<string, string | undefined>;
    now?: Date;
    fetch?: typeof fetch;
    limit?: number;
  },
): Promise<{ signals: SignalInput[]; warnings: SourceWarning[]; error: string | null }> {
  if (source.problem || !source.plugin) {
    return {
      signals: [],
      warnings: [],
      error: source.problem ?? `unknown plugin "${source.pluginId}"`,
    };
  }
  const until = options.now ?? new Date();
  const since = new Date(until.getTime() - options.lookbackDays * DAY_MS);
  const secrets: Record<string, string | undefined> = {};
  for (const [name, variable] of Object.entries(source.secretsEnv)) {
    secrets[name] = options.env[variable];
  }
  try {
    const result = await runSource(source.plugin, {
      config: source.config,
      since,
      until,
      secrets,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    const signals = [...result.signals]
      .sort((a, b) => b.observedAt.localeCompare(a.observedAt))
      .slice(0, options.limit ?? 10);
    return { signals, warnings: result.warnings, error: null };
  } catch (error) {
    return { signals: [], warnings: [], error: safeMessage(error) };
  }
}

async function runAndStore(
  options: CollectOptions,
  sourceId: string,
  plugin: SourcePlugin<unknown>,
  config: unknown,
  secrets: Record<string, string | undefined>,
  since: Date,
  until: Date,
  onStored?: (
    externalKey: string,
    signalId: string,
    signal: SignalInput,
    created: boolean,
  ) => Promise<void>,
  runOptions: { gate: boolean } = { gate: true },
): Promise<SourceRunSummary> {
  const { db, brandId } = options;
  // Plugins do not estimate their cost up front: the gate reserves 0, which still refuses when
  // AI or the collect step is switched off, or when the week's cap is already spent.
  const gate = runOptions.gate
    ? await reserveBudget(db, options.policy, {
        brandId,
        step: 'collect',
        estimateUsd: 0,
        at: until,
      })
    : ({ ok: true, reservationId: null } as const);
  if (!gate.ok) {
    return record(options, sourceId, plugin.id, since, until, {
      status: 'refused',
      error: `${gate.reason}: ${gate.message}`,
    });
  }
  let reservationOpen = true;
  try {
    const result = await runSource(plugin, {
      config,
      since,
      until,
      secrets,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    let created = 0;
    let existing = 0;
    for (const signal of result.signals) {
      const stored = await insertSignal(db, toNewSignal(signal, brandId));
      if (stored.created) created += 1;
      else existing += 1;
      await onStored?.(signal.externalKey, stored.signal.id, signal, stored.created);
    }
    for (const cost of result.costs) {
      await recordCost(db, {
        ...toRecordCost(cost, brandId),
        ...(reservationOpen && gate.reservationId ? { reservationId: gate.reservationId } : {}),
      });
      reservationOpen = false;
    }
    if (reservationOpen && gate.reservationId) await releaseReservation(db, gate.reservationId);
    reservationOpen = false;
    return record(options, sourceId, plugin.id, since, until, {
      status: 'succeeded',
      signalsCreated: created,
      signalsExisting: existing,
      warnings: result.warnings,
    });
  } catch (error) {
    if (reservationOpen && gate.reservationId) {
      await releaseReservation(db, gate.reservationId).catch(() => undefined);
    }
    return record(options, sourceId, plugin.id, since, until, {
      status: 'failed',
      error: safeMessage(error),
    });
  }
}

async function record(
  options: CollectOptions,
  sourceId: string,
  plugin: string,
  since: Date,
  until: Date,
  outcome: {
    status: 'succeeded' | 'failed' | 'refused';
    signalsCreated?: number;
    signalsExisting?: number;
    warnings?: SourceWarning[];
    error?: string;
  },
): Promise<SourceRunSummary> {
  const summary: SourceRunSummary = {
    sourceId,
    plugin,
    status: outcome.status,
    signalsCreated: outcome.signalsCreated ?? 0,
    signalsExisting: outcome.signalsExisting ?? 0,
    warnings: outcome.warnings ?? [],
    error: outcome.error ?? null,
  };
  await recordSourceRun(options.db, {
    brandId: options.brandId,
    sourceId,
    plugin,
    status: outcome.status,
    windowStart: since,
    windowEnd: until,
    signalsCreated: summary.signalsCreated,
    signalsExisting: summary.signalsExisting,
    warnings: summary.warnings,
    error: summary.error,
    startedAt: options.now ?? until,
  });
  return summary;
}

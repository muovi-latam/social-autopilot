import type { Kysely } from 'kysely';
import { sql } from 'kysely';

/**
 * The weekly planner (issue #7) and source collection:
 *
 * - plan_runs: one row per planner run for a brand and week, with its outcome (succeeded,
 *   failed, or refused by the budget), its attempts and the topics it did not keep, so a
 *   refusal or a failure is visible in the API and the web app instead of only in a log.
 * - source_runs: one row per source per collection run: counts, warnings (never the redacted
 *   text) and the error, if any.
 * - team_notes: notes a person adds by hand. They wait here until the next collection run,
 *   where the manual source turns each into a signal; `signal_id` and `collected_at` mark
 *   them as done.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table plan_runs (
      id uuid primary key default gen_random_uuid(),
      brand_id uuid not null references brands (id) on delete cascade,
      week_start date not null check (extract(isodow from week_start) = 1),
      status text not null default 'running'
        check (status in ('running', 'succeeded', 'failed', 'refused')),
      trigger text not null check (trigger in ('schedule', 'api')),
      force boolean not null default false,
      prompt_version text not null,
      model text,
      reason text,
      attempts jsonb not null default '[]'::jsonb,
      topics_created integer not null default 0 check (topics_created >= 0),
      topics_replaced integer not null default 0 check (topics_replaced >= 0),
      rejected_topics jsonb not null default '[]'::jsonb,
      started_at timestamptz not null default now(),
      finished_at timestamptz,
      check ((status = 'running') = (finished_at is null))
    );
    create index plan_runs_brand_week_idx on plan_runs (brand_id, week_start, started_at desc);

    create table source_runs (
      id uuid primary key default gen_random_uuid(),
      brand_id uuid not null references brands (id) on delete cascade,
      source_id text not null,
      plugin text not null,
      status text not null check (status in ('succeeded', 'failed', 'refused')),
      window_start timestamptz not null,
      window_end timestamptz not null,
      signals_created integer not null default 0,
      signals_existing integer not null default 0,
      warnings jsonb not null default '[]'::jsonb,
      error text,
      started_at timestamptz not null,
      finished_at timestamptz not null default now()
    );
    create index source_runs_brand_idx on source_runs (brand_id, started_at desc);

    create table team_notes (
      id uuid primary key default gen_random_uuid(),
      brand_id uuid not null references brands (id) on delete cascade,
      text text not null check (length(trim(text)) between 1 and 2000),
      observed_at timestamptz not null,
      kind text not null default 'event' check (kind in ('event', 'aggregate', 'content')),
      url text,
      tags jsonb not null default '[]'::jsonb,
      created_by text not null check (length(trim(created_by)) > 0),
      signal_id uuid references signals (id) on delete set null,
      collected_at timestamptz,
      created_at timestamptz not null default now()
    );
    create index team_notes_pending_idx on team_notes (brand_id, created_at)
      where collected_at is null;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table if exists team_notes, source_runs, plan_runs;`.execute(db);
}

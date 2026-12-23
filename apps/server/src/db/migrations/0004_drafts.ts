import type { Kysely } from 'kysely';
import { sql } from 'kysely';

/**
 * Drafting (issue #8):
 *
 * - post_versions.checks: the deterministic checks run when the version was written (platform
 *   limits, brand rules, placeholders, figures not found in the signals). Versions are
 *   immutable, so the checks of a version are written with it and never change.
 * - post_versions.generation: how the drafter produced the version (prompt version, model,
 *   attempts, who asked for a redraft); null for a version written by a person.
 * - posts: one post per topic and platform, so two drafting runs cannot both draft it.
 * - draft_runs: one row per drafting or redrafting run, with its outcome per platform, so a
 *   budget refusal or a failure is visible in the API and the web app. At most one run per
 *   topic is running at a time.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table post_versions add column checks jsonb not null default '[]'::jsonb;
    alter table post_versions add column generation jsonb;

    create unique index posts_topic_platform_key on posts (topic_id, platform)
      where topic_id is not null;

    create table draft_runs (
      id uuid primary key default gen_random_uuid(),
      brand_id uuid not null references brands (id) on delete cascade,
      topic_id uuid not null references topics (id) on delete cascade,
      post_id uuid references posts (id) on delete cascade,
      kind text not null check (kind in ('draft', 'redraft')),
      trigger text not null check (trigger in ('schedule', 'api')),
      status text not null default 'running'
        check (status in ('running', 'succeeded', 'partial', 'failed', 'refused')),
      prompt_version text not null,
      model text,
      reason text,
      platforms jsonb not null default '[]'::jsonb,
      started_at timestamptz not null default now(),
      finished_at timestamptz,
      check ((status = 'running') = (finished_at is null)),
      check ((kind = 'redraft') = (post_id is not null))
    );
    create index draft_runs_topic_idx on draft_runs (topic_id, started_at desc);
    create unique index draft_runs_one_running_key on draft_runs (topic_id)
      where status = 'running';
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table if exists draft_runs;
    drop index if exists posts_topic_platform_key;
    alter table post_versions drop column if exists generation;
    alter table post_versions drop column if exists checks;
  `.execute(db);
}

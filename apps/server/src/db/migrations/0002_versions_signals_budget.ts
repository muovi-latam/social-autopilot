import type { Kysely } from 'kysely';
import { sql } from 'kysely';

/**
 * Additions for the data model (issue #3) and the weekly budget (issue #14):
 *
 * - signals.external_key: the source's own id for an item, so collecting it twice stores it
 *   once (unique per brand and source; rows without a key are never deduplicated).
 * - topics.week_start must be a Monday (weeks start Monday 00:00 UTC).
 * - post_versions.template_id and .instruction: the layout a version uses and the
 *   plain-language instruction that produced it.
 * - budget_reservations: money held by a paid call in flight. A reservation counts against
 *   the week's cap until its cost is recorded (settled), it is released, or it expires, so
 *   two calls made at the same time cannot both spend the last of the budget.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table signals add column external_key text;
    alter table signals add constraint signals_brand_source_external_key_key
      unique (brand_id, source, external_key);

    alter table topics add constraint topics_week_start_is_monday
      check (extract(isodow from week_start) = 1);

    alter table post_versions add column template_id text;
    alter table post_versions add column instruction text;

    create table budget_reservations (
      id uuid primary key default gen_random_uuid(),
      brand_id uuid not null references brands (id) on delete cascade,
      week_start date not null check (extract(isodow from week_start) = 1),
      step text not null,
      estimate_usd numeric(14, 6) not null check (estimate_usd >= 0),
      cost_entry_id uuid references cost_entries (id) on delete set null,
      settled_at timestamptz,
      released_at timestamptz,
      expires_at timestamptz not null default now() + interval '1 hour',
      created_at timestamptz not null default now()
    );
    create index budget_reservations_open_idx on budget_reservations (brand_id, week_start)
      where settled_at is null and released_at is null;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop table if exists budget_reservations;
    alter table post_versions drop column if exists instruction;
    alter table post_versions drop column if exists template_id;
    alter table topics drop constraint if exists topics_week_start_is_monday;
    alter table signals drop constraint if exists signals_brand_source_external_key_key;
    alter table signals drop column if exists external_key;
  `.execute(db);
}

import type { Kysely } from 'kysely';
import { sql } from 'kysely';

/**
 * Checks, the approval gate and editing (issues #10 and #11).
 *
 * - post_versions.quality: the deterministic quality checks (hook, one idea, caption length,
 *   stock phrasing, readability, hashtags, call to action, links), written with the version and,
 *   like it, never changed.
 * - check_acknowledgements: a person said "I checked this figure" (or quote) for one check of
 *   one version, by its position in that version's `checks`. Versions are immutable, so the
 *   position is stable; a new version has its own checks and needs its own acknowledgements.
 *   Rows never change, and must point at a figure or quote check of that version.
 * - version_model_reviews: the `check` step's rubric for a version (hook, clarity, brand voice
 *   fit, 1 to 5), or why there is none (not configured, refused by the budget, failed). Never
 *   blocking. One row per version, never changed.
 * - post_proposals: a new version a model proposed from a person's instruction. Nothing changes
 *   until a person accepts it (a new version) or discards it. A decided proposal is final, and
 *   an accepted one must have been made on the version just before the one it wrote, so a stale
 *   proposal (made on an older version) cannot be accepted.
 * - The approval gate: an `approved` row in approvals is refused while any blocking check stands
 *   on its version (version_blocking_reasons below): a hard platform or template limit, a brand
 *   rule (banned words and claims, never-mention names, off-limits topics, forbidden contact
 *   data), a missing disclosure, a placeholder, a figure or quote not acknowledged, no finished
 *   render or a render error (for a version with a template), or library media that cannot be
 *   used (people without consent, deleted). The server checks the same rules first and lists
 *   the checks; this trigger holds even for a write that skips the code. Nothing in the
 *   configuration turns it off.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table post_versions add column quality jsonb not null default '[]'::jsonb;

    create table check_acknowledgements (
      id uuid primary key default gen_random_uuid(),
      post_version_id uuid not null references post_versions (id) on delete cascade,
      check_index integer not null check (check_index >= 0),
      code text not null check (code in ('check_figure', 'check_quote')),
      match text,
      acknowledged_by text not null check (length(trim(acknowledged_by)) > 0),
      acknowledged_at timestamptz not null default now(),
      unique (post_version_id, check_index)
    );
    create trigger check_acknowledgements_immutable before update on check_acknowledgements
      for each row execute function forbid_update();

    create function check_acknowledgement_matches() returns trigger language plpgsql as $$
    declare
      found_code text;
    begin
      select checks -> new.check_index ->> 'code' into found_code
        from post_versions where id = new.post_version_id;
      if found_code is distinct from new.code then
        raise exception 'version % has no % check at position %',
          new.post_version_id, new.code, new.check_index
          using errcode = 'check_violation';
      end if;
      return new;
    end;
    $$;
    create trigger check_acknowledgements_match before insert on check_acknowledgements
      for each row execute function check_acknowledgement_matches();

    create table version_model_reviews (
      post_version_id uuid primary key references post_versions (id) on delete cascade,
      status text not null check (status in ('done', 'skipped', 'refused', 'failed')),
      model text,
      scores jsonb,
      reason text,
      same_provider boolean not null default false,
      created_at timestamptz not null default now(),
      check ((status = 'done') = (scores is not null))
    );
    create trigger version_model_reviews_immutable before update on version_model_reviews
      for each row execute function forbid_update();

    create table post_proposals (
      id uuid primary key default gen_random_uuid(),
      brand_id uuid not null references brands (id) on delete cascade,
      post_id uuid not null references posts (id) on delete cascade,
      base_version_id uuid not null references post_versions (id) on delete cascade,
      instruction text not null check (length(trim(instruction)) > 0),
      requested_by text not null check (length(trim(requested_by)) > 0),
      status text not null default 'proposed'
        check (status in ('proposed', 'accepted', 'discarded')),
      content jsonb not null,
      template_id text,
      checks jsonb not null default '[]'::jsonb,
      quality jsonb not null default '[]'::jsonb,
      generation jsonb,
      accepted_version_id uuid references post_versions (id) on delete cascade,
      decided_by text check (length(trim(decided_by)) > 0),
      decided_at timestamptz,
      created_at timestamptz not null default now(),
      check ((status = 'proposed') = (decided_at is null)),
      check ((status = 'proposed') = (decided_by is null)),
      check ((status = 'accepted') = (accepted_version_id is not null))
    );
    create index post_proposals_post_idx on post_proposals (post_id, created_at desc);

    create function post_proposal_decided() returns trigger language plpgsql as $$
    declare
      base_number integer;
      accepted_number integer;
    begin
      if old.status <> 'proposed' then
        raise exception 'proposal % is already %', old.id, old.status
          using errcode = 'check_violation';
      end if;
      if new.content is distinct from old.content or new.base_version_id <> old.base_version_id
         or new.post_id <> old.post_id then
        raise exception 'proposal % cannot be changed, only decided', old.id
          using errcode = 'restrict_violation';
      end if;
      if new.status = 'accepted' then
        select version_number into base_number from post_versions where id = new.base_version_id;
        select version_number into accepted_number from post_versions
          where id = new.accepted_version_id and post_id = new.post_id;
        if accepted_number is distinct from base_number + 1 then
          raise exception 'proposal % was made on an older version and cannot be accepted', old.id
            using errcode = 'check_violation';
        end if;
      end if;
      return new;
    end;
    $$;
    create trigger post_proposals_decided before update on post_proposals
      for each row execute function post_proposal_decided();

    -- What blocks approval of a version; empty when nothing does. Mirrors the server's
    -- review (packages/core/src/review.ts: draftCheckBlocking, renderCheckBlocking).
    create function version_blocking_reasons(version_id uuid) returns text[]
      language plpgsql stable as $$
    declare
      v record;
      done_set record;
      reasons text[] := '{}';
    begin
      select id, checks, content into v from post_versions where id = version_id;
      if not found then
        return array['version not found'];
      end if;

      reasons := reasons || array(
        select format('%s (%s): %s', c ->> 'code', c ->> 'where', c ->> 'message')
          from jsonb_array_elements(v.checks) with ordinality as e(c, n)
          where coalesce((c ->> 'hardLimit')::boolean, false)
             or c ->> 'code' in ('brand_rule', 'missing_disclosure', 'placeholder')
             or (c ->> 'code' in ('check_figure', 'check_quote') and not exists (
                   select 1 from check_acknowledgements a
                     where a.post_version_id = v.id and a.check_index = e.n - 1))
          order by e.n);

      if coalesce(v.content -> 'mediaPlan' ->> 'templateId', '') <> '' then
        select id, checks into done_set from render_sets
          where post_version_id = v.id and status = 'done'
          order by queued_at desc limit 1;
        if not found then
          reasons := reasons || 'render: no finished render'::text;
        else
          reasons := reasons || array(
            select format('render %s (%s): %s', c ->> 'code', c ->> 'where', c ->> 'message')
              from jsonb_array_elements(done_set.checks) as c
              where c ->> 'severity' = 'error');
        end if;
      end if;

      reasons := reasons || array(
        select format('media %s: cannot be used', u.slot)
          from media_usages u join media_items m on m.id = u.media_id
          where u.post_version_id = v.id and not m.usable
          order by u.slot_index);
      return reasons;
    end;
    $$;

    create function approval_requires_clear_checks() returns trigger language plpgsql as $$
    declare
      reasons text[];
    begin
      reasons := version_blocking_reasons(new.post_version_id);
      if cardinality(reasons) > 0 then
        raise exception 'approval refused, blocking checks: %', array_to_string(reasons, '; ')
          using errcode = 'check_violation';
      end if;
      return new;
    end;
    $$;
    create trigger approvals_require_clear_checks before insert on approvals
      for each row when (new.decision = 'approved')
      execute function approval_requires_clear_checks();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop trigger if exists approvals_require_clear_checks on approvals;
    drop function if exists approval_requires_clear_checks, version_blocking_reasons;
    drop table if exists post_proposals, version_model_reviews, check_acknowledgements;
    drop function if exists post_proposal_decided, check_acknowledgement_matches;
    alter table post_versions drop column if exists quality;
  `.execute(db);
}

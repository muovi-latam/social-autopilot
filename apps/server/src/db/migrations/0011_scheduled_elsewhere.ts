import type { Kysely } from 'kysely';
import { sql } from 'kysely';

/**
 * Scheduled in the platform's own tool (issue #46, part A). A person posting by hand can
 * schedule the post in Business Suite, YouTube Studio, LinkedIn or TikTok Studio and record
 * here when it will go up. At that time the post is "to be confirmed": the person checks it is
 * up and marks it as posted with its link, as for any manual posting (migration 0009).
 *
 * - manual_posting_events gains two kinds: `scheduled` (with `scheduled_for`, the time set on
 *   the platform; no publication, no reason) and `unscheduled` (the undo, with a reason).
 * - external_schedules: at most one per post, the post's current schedule elsewhere. It is
 *   written only in the transaction that recorded its `scheduled` event, for the post's
 *   latest version, approved and with no blocking check, of an approved or scheduled post
 *   posted by hand (the post's or its platform's mode is `manual`), for a time after the
 *   moment it was marked. It is never edited.
 * - It goes away only with an event of the same transaction: `unscheduled` less than
 *   10 minutes after it was marked (MANUAL_UNDO_WINDOW_MINUTES in @social-autopilot/core,
 *   the same window as undoing "posted"), or `not_posted`; or with its post.
 * - While it stands and the post is not published, the post stays `scheduled` at that time:
 *   moving it, unscheduling it or rejecting it is refused, and so is a new version (the
 *   platform holds the approved one). Confirming it (posted) works as before; undoing that
 *   puts the post back to scheduled at the same time, still scheduled elsewhere.
 * - Undoing the schedule puts the post back where it was: its earlier time (`previous_at`),
 *   or approved with no time.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    do $$
    declare c record;
    begin
      for c in select conname from pg_constraint
                 where conrelid = 'manual_posting_events'::regclass and contype = 'c'
                   and pg_get_constraintdef(oid) ~ 'kind' loop
        execute format('alter table manual_posting_events drop constraint %I', c.conname);
      end loop;
    end;
    $$;

    alter table manual_posting_events
      add column scheduled_for timestamptz,
      add constraint manual_posting_events_kind_check
        check (kind in ('posted', 'undone', 'not_posted', 'scheduled', 'unscheduled')),
      add constraint manual_posting_events_publication_check
        check ((kind in ('posted', 'undone')) = (publication_id is not null)),
      add constraint manual_posting_events_reason_presence_check
        check ((kind in ('posted', 'scheduled')) = (reason is null)),
      add constraint manual_posting_events_permalink_kind_check
        check (kind = 'posted' or permalink is null),
      add constraint manual_posting_events_scheduled_for_check
        check ((kind = 'scheduled') = (scheduled_for is not null));

    create table external_schedules (
      post_id uuid primary key references posts (id) on delete cascade,
      brand_id uuid not null references brands (id) on delete cascade,
      post_version_id uuid not null,
      platform text not null
        check (platform in ('instagram', 'facebook', 'x', 'youtube', 'linkedin', 'tiktok')),
      scheduled_for timestamptz not null,
      scheduled_by text not null check (length(trim(scheduled_by)) > 0),
      marked_at timestamptz not null,
      previous_at timestamptz,
      created_at timestamptz not null default now(),
      foreign key (post_version_id, post_id)
        references post_versions (id, post_id) on delete cascade,
      check (scheduled_for > marked_at)
    );
    create index external_schedules_brand_idx on external_schedules (brand_id, scheduled_for);
    create trigger external_schedules_immutable before update on external_schedules
      for each row execute function forbid_update();

    create function external_schedule_allowed() returns trigger language plpgsql as $$
    declare
      p record;
      latest uuid;
      connection_mode text;
    begin
      select * into p from posts where id = new.post_id;
      if not found then
        raise exception 'post % not found', new.post_id using errcode = 'foreign_key_violation';
      end if;
      select mode into connection_mode from platform_connections
        where brand_id = p.brand_id and platform = p.platform;
      if not (p.publish_mode = 'manual' or coalesce(connection_mode, 'manual') = 'manual') then
        raise exception 'post % is published through the API; only a post posted by hand is scheduled elsewhere', p.id
          using errcode = 'check_violation';
      end if;
      if p.status not in ('approved', 'scheduled') then
        raise exception 'post % is %; only an approved or scheduled post can be scheduled elsewhere', p.id, p.status
          using errcode = 'check_violation';
      end if;
      if new.brand_id <> p.brand_id or new.platform <> p.platform then
        raise exception 'the schedule of post % must match its brand and platform', p.id
          using errcode = 'check_violation';
      end if;
      select id into latest from post_versions where post_id = p.id
        order by version_number desc limit 1;
      if latest is distinct from new.post_version_id then
        raise exception 'only the latest version of post % can be scheduled elsewhere', p.id
          using errcode = 'check_violation';
      end if;
      if not exists (select 1 from approvals
                       where post_version_id = new.post_version_id and decision = 'approved') then
        raise exception 'post % has no approval for its latest version', p.id
          using errcode = 'check_violation';
      end if;
      if cardinality(version_blocking_reasons(new.post_version_id)) > 0 then
        raise exception 'the latest version of post % has blocking checks', p.id
          using errcode = 'check_violation';
      end if;
      if not exists (
        select 1 from manual_posting_events e
          where e.post_id = new.post_id and e.post_version_id = new.post_version_id
            and e.kind = 'scheduled' and e.created_at = now()
            and e.scheduled_for = new.scheduled_for and e.at = new.marked_at
            and e.actor = new.scheduled_by
      ) then
        raise exception 'a schedule elsewhere is recorded with its event'
          using errcode = 'check_violation';
      end if;
      if new.marked_at > now() + interval '1 minute' then
        raise exception 'a schedule elsewhere cannot be marked in the future'
          using errcode = 'check_violation';
      end if;
      return new;
    end;
    $$;
    create trigger external_schedules_allowed before insert on external_schedules
      for each row execute function external_schedule_allowed();

    create function external_schedule_removal() returns trigger language plpgsql as $$
    begin
      if not exists (select 1 from posts where id = old.post_id) then
        return old;
      end if;
      if exists (
        select 1 from manual_posting_events e
          where e.post_id = old.post_id and e.created_at = now()
            and (
              e.kind = 'not_posted'
              or (e.kind = 'unscheduled'
                  and e.at >= old.marked_at
                  and e.at < old.marked_at + interval '10 minutes'
                  and e.at <= now() + interval '1 minute')
            )
      ) then
        return old;
      end if;
      raise exception 'the schedule elsewhere of post % can be undone only within 10 minutes; mark it as not posted instead', old.post_id
        using errcode = 'check_violation';
    end;
    $$;
    create trigger external_schedules_removal before delete on external_schedules
      for each row execute function external_schedule_removal();

    create function post_keeps_external_schedule() returns trigger language plpgsql as $$
    declare
      s record;
    begin
      select * into s from external_schedules where post_id = new.id;
      if found and new.status <> 'published'
         and (new.status <> 'scheduled' or new.scheduled_at is distinct from s.scheduled_for) then
        raise exception 'post % is scheduled on %; undo that or mark it as not posted first', new.id, s.platform
          using errcode = 'check_violation';
      end if;
      return new;
    end;
    $$;
    create trigger posts_keep_external_schedule before update of status, scheduled_at on posts
      for each row execute function post_keeps_external_schedule();

    create function new_version_refused_while_scheduled_elsewhere() returns trigger
      language plpgsql as $$
    declare
      s record;
    begin
      select e.platform into s from external_schedules e
        join posts p on p.id = e.post_id
        where e.post_id = new.post_id and p.status <> 'published';
      if found then
        raise exception 'post % is scheduled on % with its approved version; undo that or mark it as not posted before editing', new.post_id, s.platform
          using errcode = 'check_violation';
      end if;
      return new;
    end;
    $$;
    create trigger post_versions_refuse_while_scheduled_elsewhere before insert on post_versions
      for each row execute function new_version_refused_while_scheduled_elsewhere();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop trigger if exists post_versions_refuse_while_scheduled_elsewhere on post_versions;
    drop trigger if exists posts_keep_external_schedule on posts;
    drop table if exists external_schedules;
    drop function if exists new_version_refused_while_scheduled_elsewhere,
      post_keeps_external_schedule, external_schedule_removal, external_schedule_allowed;

    delete from manual_posting_events where kind in ('scheduled', 'unscheduled');
    alter table manual_posting_events
      drop constraint if exists manual_posting_events_kind_check,
      drop constraint if exists manual_posting_events_publication_check,
      drop constraint if exists manual_posting_events_reason_presence_check,
      drop constraint if exists manual_posting_events_permalink_kind_check,
      drop constraint if exists manual_posting_events_scheduled_for_check,
      drop column if exists scheduled_for,
      add constraint manual_posting_events_kind_check
        check (kind in ('posted', 'undone', 'not_posted')),
      add check ((kind = 'not_posted') = (publication_id is null)),
      add check ((kind = 'posted') = (reason is null)),
      add check (kind = 'posted' or permalink is null);
  `.execute(db);
}

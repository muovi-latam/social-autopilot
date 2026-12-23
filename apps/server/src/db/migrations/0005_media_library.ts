import type { Kysely } from 'kysely';
import { sql } from 'kysely';

/**
 * The media library (issue #27).
 *
 * - media_items: one row per photo or clip of a brand. The file lives in the media store
 *   (local disk or S3) under a content address; `sha256` is the hash of the file as uploaded
 *   and is unique per brand among items not deleted, so uploading the same file twice stores
 *   it once. Items are soft-deleted (`deleted_at`): versions that used them keep pointing at
 *   them.
 * - Consent: an item with people visible can go into a post only once someone recorded their
 *   consent (who, when, the scope). `usable` says whether it can be used now.
 * - Provenance: `ai_generated` items always name their provider and model; other items never do.
 * - `search`: the words of the tags, description and alt text, for Postgres full-text search
 *   with the `simple` configuration (no stemming, any language).
 * - media_usages: which library item each media-plan slot of each version uses. Rows are
 *   written by a trigger from the version's content (`content.mediaPlan.slots[i].resolved`),
 *   so the index can never disagree with the version, and like versions they never change.
 *   The same trigger refuses an item of another brand, a deleted one, or one showing people
 *   without consent: the rule holds even for a write that skips the code.
 * - A post cannot be approved, scheduled or published while its latest version uses an item
 *   that is not usable; withdrawing consent sends approved and scheduled posts that use the
 *   item back to draft; and an item used by a scheduled or published post cannot be deleted.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create function media_search_document(description text, alt text, tags text[])
      returns tsvector language sql immutable parallel safe as $$
        select to_tsvector('simple',
          coalesce(description, '') || ' ' || coalesce(alt, '') || ' ' ||
          coalesce(array_to_string(tags, ' '), ''))
      $$;

    create table media_items (
      id uuid primary key default gen_random_uuid(),
      brand_id uuid not null references brands (id) on delete cascade,
      kind text not null check (kind in ('image', 'video')),
      mime text not null
        check (mime in ('image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/quicktime')),
      size_bytes bigint not null check (size_bytes > 0),
      width integer check (width > 0),
      height integer check (height > 0),
      duration_seconds numeric(10, 3) check (duration_seconds >= 0),
      sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
      storage_key text not null,
      thumb_key text,
      tags text[] not null default '{}',
      description text,
      alt text,
      source text not null check (source in ('own', 'stock_licensed', 'ai_generated')),
      ai_provider text,
      ai_model text,
      people_visible boolean not null default false,
      consent_recorded_by text check (length(trim(consent_recorded_by)) > 0),
      consent_recorded_at timestamptz,
      consent_scope text,
      uploaded_by text not null check (length(trim(uploaded_by)) > 0),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      deleted_at timestamptz,
      usable boolean generated always as (
        deleted_at is null and (not people_visible or consent_recorded_at is not null)
      ) stored,
      search tsvector generated always as (media_search_document(description, alt, tags)) stored,
      check ((source = 'ai_generated') = (ai_provider is not null and ai_model is not null)),
      check (source = 'ai_generated' or (ai_provider is null and ai_model is null)),
      check ((consent_recorded_by is null) = (consent_recorded_at is null)),
      check (consent_scope is null or consent_recorded_at is not null),
      check (consent_recorded_at is null or people_visible),
      check (kind = 'video' or duration_seconds is null)
    );
    create unique index media_items_brand_sha_key on media_items (brand_id, sha256)
      where deleted_at is null;
    create index media_items_brand_created_idx on media_items (brand_id, created_at desc);
    create index media_items_search_idx on media_items using gin (search);
    create index media_items_tags_idx on media_items using gin (tags);

    create table media_usages (
      post_version_id uuid not null references post_versions (id) on delete cascade,
      post_id uuid not null references posts (id) on delete cascade,
      slot_index integer not null check (slot_index >= 0),
      slot text not null,
      -- No action (checked at the end of the statement): an item a version uses cannot be
      -- removed on its own, while deleting a brand still removes everything at once.
      media_id uuid not null references media_items (id),
      created_at timestamptz not null default now(),
      primary key (post_version_id, slot_index)
    );
    create index media_usages_media_idx on media_usages (media_id);
    create index media_usages_post_idx on media_usages (post_id);
    create trigger media_usages_immutable before update on media_usages
      for each row execute function forbid_update();

    -- The usages of a new version, from its content; refuses media that cannot be used.
    create function post_version_media_usages() returns trigger language plpgsql as $$
    declare
      slot jsonb;
      idx integer := 0;
      media_id uuid;
      item record;
      post_brand uuid;
    begin
      select brand_id into post_brand from posts where id = new.post_id;
      for slot in
        select value from jsonb_array_elements(
          case jsonb_typeof(new.content -> 'mediaPlan' -> 'slots')
            when 'array' then new.content -> 'mediaPlan' -> 'slots' else '[]'::jsonb end)
      loop
        media_id := (slot -> 'resolved' ->> 'mediaId')::uuid;
        if media_id is not null then
          select id, brand_id, usable, deleted_at into item
            from media_items where id = media_id for share;
          if not found then
            raise exception 'media item % does not exist', media_id
              using errcode = 'foreign_key_violation';
          end if;
          if item.brand_id <> post_brand then
            raise exception 'media item % belongs to another brand', media_id
              using errcode = 'check_violation';
          end if;
          if not item.usable then
            raise exception 'media item % cannot be used: %', media_id,
              case when item.deleted_at is not null then 'it was deleted'
                   else 'it shows people and no consent is recorded' end
              using errcode = 'check_violation';
          end if;
          insert into media_usages (post_version_id, post_id, slot_index, slot, media_id)
            values (new.id, new.post_id, idx, coalesce(slot ->> 'slot', ''), media_id);
        end if;
        idx := idx + 1;
      end loop;
      return new;
    end;
    $$;
    create trigger post_versions_media_usages after insert on post_versions
      for each row execute function post_version_media_usages();

    -- A post leaves draft only when every library item of its latest version can be used.
    create function require_usable_media() returns trigger language plpgsql as $$
    declare
      blocked uuid;
    begin
      if new.status in ('approved', 'scheduled', 'published') then
        select u.media_id into blocked
          from media_usages u
          join media_items m on m.id = u.media_id
          where u.post_version_id = (
            select id from post_versions where post_id = new.id
              order by version_number desc limit 1)
            and not m.usable
          limit 1;
        if blocked is not null then
          raise exception 'post % uses media item % that cannot be used (consent or deleted)',
            new.id, blocked using errcode = 'check_violation';
        end if;
      end if;
      return new;
    end;
    $$;
    create trigger posts_require_usable_media before insert or update of status on posts
      for each row execute function require_usable_media();

    -- Deleting an item used by a scheduled or published post is refused; an item that
    -- becomes unusable sends the approved or scheduled posts using it back to draft.
    create function media_item_usability_changed() returns trigger language plpgsql as $$
    begin
      if old.deleted_at is null and new.deleted_at is not null and exists (
        select 1 from media_usages u
          join posts p on p.id = u.post_id
          where u.media_id = new.id
            and p.status in ('scheduled', 'published')
            and u.post_version_id = (
              select id from post_versions where post_id = p.id
                order by version_number desc limit 1)
      ) then
        raise exception 'media item % is used by a scheduled or published post', new.id
          using errcode = 'restrict_violation';
      end if;
      if old.usable and not new.usable then
        update posts p set status = 'draft', updated_at = now()
          where p.status in ('approved', 'scheduled')
            and exists (
              select 1 from media_usages u
                where u.media_id = new.id and u.post_id = p.id
                  and u.post_version_id = (
                    select id from post_versions where post_id = p.id
                      order by version_number desc limit 1));
      end if;
      return new;
    end;
    $$;
    create trigger media_items_usability after update on media_items
      for each row execute function media_item_usability_changed();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop trigger if exists posts_require_usable_media on posts;
    drop trigger if exists post_versions_media_usages on post_versions;
    drop table if exists media_usages;
    drop table if exists media_items;
    drop function if exists media_item_usability_changed, require_usable_media,
      post_version_media_usages, media_search_document;
  `.execute(db);
}

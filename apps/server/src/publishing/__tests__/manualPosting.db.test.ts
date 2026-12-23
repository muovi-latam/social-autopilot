import { Readable } from 'node:stream';
import { expect, it } from 'vitest';
import type { Platform, PostFormat } from '@social-autopilot/core';
import { describeWithDb, useTestDatabase } from '../../__tests__/helpers/db.js';
import type { AppDeps } from '../../app.js';
import { buildApp } from '../../app.js';
import { loadPlatformLimits } from '../../drafts/platformLimits.js';
import {
  addVersion,
  approveVersion,
  createPost,
  getPost,
  schedulePost,
} from '../../store/index.js';
import { approvedTopic, brand } from '../../store/__tests__/fixtures.js';
import { createManualPosting } from '../manual.js';
import { createPgPublicationStore, createPgReminderStore } from '../pgPublicationStore.js';
import { readStoredZip } from '../zip.js';

const getDb = useTestDatabase();
const CLEAN = 'Pipes by outside walls freeze first. Wrap them before the cold snap.';
const limits = await loadPlatformLimits();

async function setup(start = '2026-01-13T12:05:00Z') {
  const db = getDb();
  const b = await brand(db);
  let clock = new Date(start);
  const store = createPgPublicationStore(db);
  const posting = createManualPosting({ store, now: () => clock });
  const files = new Map<string, Buffer>();

  /** An approved post, scheduled at `at` unless null. */
  const post = async (
    options: { platform?: Platform; format?: PostFormat; at?: string | null } = {},
  ) => {
    const topic = await approvedTopic(db, b.id);
    const created = await createPost(db, {
      topicId: topic.id,
      platform: options.platform ?? 'x',
      format: options.format ?? 'text',
      content: { text: CLEAN, media: [] },
      createdBy: 'drafter',
    });
    const version = created.versions[0];
    if (!version) throw new Error('no version');
    await approveVersion(db, { postVersionId: version.id, approver: 'ana@example.com' });
    if (options.at !== null) {
      await schedulePost(db, {
        postId: created.id,
        scheduledAt: options.at ?? '2026-01-13T12:00:00Z',
      });
    }
    return { id: created.id, versionId: version.id };
  };

  /** A finished render of the version with `count` PNG slides, served from memory. */
  const render = async (postId: string, versionId: string, count: number) => {
    const set = await db
      .insertInto('render_sets')
      .values({
        brand_id: b.id,
        post_id: postId,
        post_version_id: versionId,
        trigger: 'version',
        requested_by: null,
        status: 'done',
        reason: null,
        checks: '[]',
        started_at: new Date(),
        finished_at: new Date(),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    for (let i = count - 1; i >= 0; i--) {
      const row = await db
        .insertInto('renders')
        .values({
          render_set_id: set.id,
          post_version_id: versionId,
          kind: 'image',
          index: i,
          storage_key: `renders/test-${i}.png`,
          mime: 'image/png',
          width: 1080,
          height: 1350,
          size_bytes: 5,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      files.set(row.id, Buffer.from(`png-${i}`));
    }
  };

  const app = buildApp({
    posting: {
      brandId: b.id,
      timeZone: 'America/Argentina/Buenos_Aires',
      posting,
      getPost: (id: string) => getPost(db, id),
      limits: () => limits,
      async openFile(fileId: string) {
        const data = files.get(fileId);
        return data ? { body: Readable.from([data]), contentType: 'image/png' } : null;
      },
    },
  } as unknown as AppDeps);

  return {
    db,
    brandId: b.id,
    posting,
    post,
    render,
    app,
    setNow: (iso: string) => {
      clock = new Date(iso);
    },
  };
}

describeWithDb('posting by hand, on Postgres', () => {
  it('marks the approved latest version as posted and refuses everything else', async () => {
    const { db, app, post } = await setup();
    const p = await post();
    const off = await app.inject({
      method: 'POST',
      url: `/posts/${p.id}/posted`,
      payload: { versionId: p.versionId, postedBy: 'Ana', permalink: 'https://evil.example/x.com' },
    });
    expect(off.statusCode).toBe(400);
    expect(off.json().error).toMatch(/x\.com/);

    const ok = await app.inject({
      method: 'POST',
      url: `/posts/${p.id}/posted`,
      payload: {
        versionId: p.versionId,
        postedBy: 'Ana',
        permalink: 'https://x.com/acme/status/9',
      },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().publication).toMatchObject({
      mode: 'manual',
      status: 'published',
      publishedBy: 'Ana',
      permalink: 'https://x.com/acme/status/9',
    });
    expect(ok.json().post).toMatchObject({
      status: 'published',
      publishedAt: '2026-01-13T12:05:00.000Z',
    });
    expect(ok.json().post.publications).toMatchObject([{ mode: 'manual', status: 'published' }]);
    expect(
      await db.selectFrom('manual_posting_events').select(['kind', 'actor', 'permalink']).execute(),
    ).toEqual([{ kind: 'posted', actor: 'Ana', permalink: 'https://x.com/acme/status/9' }]);

    const again = await app.inject({
      method: 'POST',
      url: `/posts/${p.id}/posted`,
      payload: { versionId: p.versionId, postedBy: 'Ana' },
    });
    expect(again.statusCode).toBe(409);
    // A published post takes no new version (migration 0001).
    await expect(
      addVersion(db, { postId: p.id, content: { text: 'x', media: [] }, createdBy: 'ana' }),
    ).rejects.toMatchObject({ code: 'conflict' });
  });

  it('refuses a stale or unapproved version, in code and in the database', async () => {
    const { db, app, post, brandId } = await setup();
    const p = await post();
    // A new version sends the post back to draft (and is not approved).
    const v2 = await addVersion(db, {
      postId: p.id,
      content: { text: `${CLEAN} Now.`, media: [] },
      createdBy: 'ana',
    });
    for (const versionId of [p.versionId, v2.id]) {
      const res = await app.inject({
        method: 'POST',
        url: `/posts/${p.id}/posted`,
        payload: { versionId, postedBy: 'Ana' },
      });
      expect(res.statusCode, versionId).toBe(409);
    }
    // Written straight to the shared table: the approval trigger of 0001 refuses it.
    for (const versionId of [p.versionId, v2.id]) {
      await expect(
        db
          .insertInto('publications')
          .values({
            brand_id: brandId,
            post_id: p.id,
            post_version_id: versionId,
            platform: 'x',
            mode: 'manual',
            status: 'published',
            published_by: 'Ana',
            published_at: new Date(),
          })
          .execute(),
      ).rejects.toMatchObject({ code: '23514' });
    }
    expect(await db.selectFrom('publications').selectAll().execute()).toEqual([]);
    expect(await db.selectFrom('manual_posting_events').selectAll().execute()).toEqual([]);
  });

  it('keeps a published publication final except for an undo with its reason, in time', async () => {
    const { db, posting, post, brandId } = await setup();
    const p = await post();
    const publication = await posting.markPosted(p.id, { versionId: p.versionId, postedBy: 'Ana' });
    const back = { status: 'queued' as const, published_at: null, published_by: null };
    await expect(
      db
        .updateTable('publications')
        .set({ permalink: 'https://x.com/other' })
        .where('id', '=', publication.id)
        .execute(),
    ).rejects.toMatchObject({ code: '23514' });
    // No `undone` event in this transaction: refused.
    await expect(
      db.updateTable('publications').set(back).where('id', '=', publication.id).execute(),
    ).rejects.toMatchObject({ code: '23514' });
    // An `undone` event timed after the window: refused.
    await expect(
      db.transaction().execute(async (trx) => {
        await trx
          .insertInto('manual_posting_events')
          .values({
            brand_id: brandId,
            post_id: p.id,
            post_version_id: p.versionId,
            publication_id: publication.id,
            kind: 'undone',
            actor: 'Ana',
            reason: 'Too late',
            permalink: null,
            at: new Date('2026-01-13T12:15:00Z'),
          })
          .execute();
        await trx.updateTable('publications').set(back).where('id', '=', publication.id).execute();
      }),
    ).rejects.toMatchObject({ code: '23514' });
    expect((await getPost(db, p.id))?.status).toBe('published');
    // Events are history.
    await expect(
      db
        .updateTable('manual_posting_events')
        .set({ actor: 'Bo' })
        .where('post_id', '=', p.id)
        .execute(),
    ).rejects.toMatchObject({ code: '23001' });
    // The undo itself, in time and with its reason, goes through.
    await posting.undo(p.id, { by: 'Ana', reason: 'Wrong account' });
    expect((await getPost(db, p.id))?.status).toBe('scheduled');
  });

  it('undoes within 10 minutes with a reason, then refuses', async () => {
    const { app, post, setNow, db } = await setup();
    const p = await post();
    const posted = await app.inject({
      method: 'POST',
      url: `/posts/${p.id}/posted`,
      payload: { versionId: p.versionId, postedBy: 'Ana' },
    });
    const listed = await app.inject({ method: 'GET', url: `/posts/${p.id}/posting-history` });
    expect(listed.json().undoUntil).toBe('2026-01-13T12:15:00.000Z');
    const noReason = await app.inject({
      method: 'POST',
      url: `/posts/${p.id}/posted/undo`,
      payload: { by: 'Ana' },
    });
    expect(noReason.statusCode).toBe(400);
    setNow('2026-01-13T12:10:00Z');
    const undone = await app.inject({
      method: 'POST',
      url: `/posts/${p.id}/posted/undo`,
      payload: { by: 'Ana', reason: 'Posted to the wrong page' },
    });
    expect(undone.statusCode).toBe(200);
    expect(undone.json().publication).toMatchObject({
      id: posted.json().publication.id,
      mode: 'manual',
      status: 'queued',
      publishedAt: null,
    });
    expect(undone.json().post).toMatchObject({
      status: 'scheduled',
      scheduledAt: '2026-01-13T12:00:00.000Z',
      publishedAt: null,
    });

    // Posted again (the same publication), and the window passes.
    setNow('2026-01-13T12:11:00Z');
    const again = await app.inject({
      method: 'POST',
      url: `/posts/${p.id}/posted`,
      payload: { versionId: p.versionId, postedBy: 'Bo' },
    });
    expect(again.json().publication).toMatchObject({
      id: posted.json().publication.id,
      status: 'published',
      publishedBy: 'Bo',
    });
    setNow('2026-01-13T12:21:01Z');
    const late = await app.inject({
      method: 'POST',
      url: `/posts/${p.id}/posted/undo`,
      payload: { by: 'Ana', reason: 'Too late' },
    });
    expect(late.statusCode).toBe(409);
    expect((await getPost(db, p.id))?.status).toBe('published');
    const history = (
      await app.inject({ method: 'GET', url: `/posts/${p.id}/posting-history` })
    ).json();
    expect(history.undoUntil).toBeNull();
    expect(
      history.events.map((e: { kind: string; by: string; reason: string | null }) => [
        e.kind,
        e.by,
        e.reason,
      ]),
    ).toEqual([
      ['posted', 'Bo', null],
      ['undone', 'Ana', 'Posted to the wrong page'],
      ['posted', 'Ana', null],
    ]);
    expect(await db.selectFrom('publications').select('status').execute()).toEqual([
      { status: 'published' },
    ]);
  });

  it('marks a post as not posted: back to draft, off the schedule, approval needed again', async () => {
    const { app, post, db } = await setup();
    const p = await post();
    const res = await app.inject({
      method: 'POST',
      url: `/posts/${p.id}/not-posted`,
      payload: { by: 'Ana', reason: 'The offer ended' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().event).toMatchObject({
      kind: 'not_posted',
      publicationId: null,
      by: 'Ana',
      reason: 'The offer ended',
    });
    expect(res.json().post).toMatchObject({ status: 'draft', scheduledAt: null });
    expect(await db.selectFrom('publications').selectAll().execute()).toEqual([]);
    await expect(
      schedulePost(db, { postId: p.id, scheduledAt: '2026-01-14T12:00:00Z' }),
    ).rejects.toMatchObject({ code: 'not_approved' });
  });

  it('refuses a post whose platform publishes through the API, and leaves it out of the queue', async () => {
    const { app, post, db, brandId } = await setup('2026-01-13T12:00:00Z');
    await db
      .insertInto('platform_connections')
      .values({ brand_id: brandId, platform: 'facebook', mode: 'api', credential_id: null })
      .execute();
    const p = await post({ platform: 'facebook', at: '2026-01-13T11:00:00Z' });
    expect((await getPost(db, p.id))?.publishMode).toBe('api');
    const res = await app.inject({
      method: 'POST',
      url: `/posts/${p.id}/posted`,
      payload: { versionId: p.versionId, postedBy: 'Ana' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/API/);
    const queue = await app.inject({ method: 'GET', url: '/to-post?days=7' });
    expect(queue.json().items).toEqual([]);
  });

  it('lists the queue by time, without drafts, unapproved or blocked posts', async () => {
    const { app, post, db, setNow } = await setup('2026-01-13T12:00:00Z');
    const later = await post({ platform: 'youtube', at: '2026-01-14T09:00:00Z' });
    const early = await post({ platform: 'x', at: '2026-01-13T09:00:00Z' });
    const sameB = await post({ platform: 'tiktok', at: '2026-01-13T11:30:00Z' });
    const sameA = await post({ platform: 'linkedin', at: '2026-01-13T11:30:00Z' });
    await post({ platform: 'facebook', at: null }); // approved, no time
    const edited = await post({ platform: 'instagram', at: '2026-01-13T10:00:00Z' });
    await addVersion(db, {
      postId: edited.id,
      content: { text: CLEAN, media: [] },
      createdBy: 'ana',
    });
    setNow('2026-01-13T12:00:00Z');
    const res = await app.inject({ method: 'GET', url: '/to-post?days=7' });
    expect(res.statusCode).toBe(200);
    expect(
      res.json().items.map((i: { postId: string; state: string }) => [i.postId, i.state]),
    ).toEqual([
      [early.id, 'overdue'],
      [sameA.id, 'due'],
      [sameB.id, 'due'],
      [later.id, 'upcoming'],
    ]);
    expect(res.json().timezone).toBe('America/Argentina/Buenos_Aires');
  });

  it('serves the kit, its files with their names, and a deterministic zip', async () => {
    const { app, post, render } = await setup();
    const p = await post({ platform: 'instagram', format: 'carousel' });
    await render(p.id, p.versionId, 3);
    const kit = (await app.inject({ method: 'GET', url: `/posts/${p.id}/kit` })).json();
    expect(kit.ready).toBe(true);
    const short = p.id.slice(0, 8);
    expect(kit.files.map((f: { name: string }) => f.name)).toEqual(
      [1, 2, 3].map((n) => `2026-01-13-instagram-carousel-${short}-v1-slide-0${n}.png`),
    );
    const one = await app.inject({
      method: 'GET',
      url: `/posts/${p.id}/kit/files/${kit.files[1].fileId}`,
    });
    expect(one.statusCode).toBe(200);
    expect(one.headers['content-disposition']).toBe(`attachment; filename="${kit.files[1].name}"`);
    expect(one.body).toBe('png-1');

    const zipA = await app.inject({ method: 'GET', url: `/posts/${p.id}/kit/archive` });
    const zipB = await app.inject({ method: 'GET', url: `/posts/${p.id}/kit/archive` });
    expect(zipA.statusCode).toBe(200);
    expect(zipA.headers['content-type']).toBe('application/zip');
    expect(zipA.rawPayload.equals(zipB.rawPayload)).toBe(true);
    expect(
      readStoredZip(zipA.rawPayload).map((e) => [e.name, Buffer.from(e.data).toString()]),
    ).toEqual(kit.files.map((f: { name: string }, i: number) => [f.name, `png-${i}`]));

    // A file of another post is not in this kit.
    const other = await post({ platform: 'x' });
    const foreign = await app.inject({
      method: 'GET',
      url: `/posts/${other.id}/kit/files/${kit.files[0].fileId}`,
    });
    expect(foreign.statusCode).toBe(404);
  });

  it('claims each reminder once and retries a failure after a minute', async () => {
    const { db, post } = await setup();
    const p = await post();
    const reminders = createPgReminderStore(db);
    const at = new Date('2026-01-13T12:00:00Z');
    const opts = (now: string) => ({ now: new Date(now), maxAttempts: 3, retryAfterMs: 60_000 });
    expect(await reminders.claim(p.id, at, opts('2026-01-13T12:00:10Z'))).toBe(true);
    expect(await reminders.claim(p.id, at, opts('2026-01-13T12:00:20Z'))).toBe(false);
    await reminders.markFailed(p.id, at, 'the webhook answered 500');
    expect(await reminders.claim(p.id, at, opts('2026-01-13T12:01:10Z'))).toBe(true);
    await reminders.markSent(p.id, at, new Date('2026-01-13T12:01:11Z'));
    expect(await reminders.claim(p.id, at, opts('2026-01-13T12:05:00Z'))).toBe(false);
    // A post moved to another time gets its own reminder.
    expect(
      await reminders.claim(p.id, new Date('2026-01-14T12:00:00Z'), opts('2026-01-14T12:00:01Z')),
    ).toBe(true);
  });
});

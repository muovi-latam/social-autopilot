import { Readable } from 'node:stream';
import { expect, it } from 'vitest';
import type { Platform, PostContent, PostFormat } from '@social-autopilot/core';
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
  unschedulePost,
} from '../../store/index.js';
import { approvedTopic, brand } from '../../store/__tests__/fixtures.js';
import { createManualPosting } from '../manual.js';
import { createPgPublicationStore } from '../pgPublicationStore.js';
import { readStoredZip } from '../zip.js';

/**
 * Issue #46, part A, on the database: "Mark as scheduled" in the platform's own tool, its undo,
 * the confirmation once its time came, the guards of migration 0011, and the week's zip.
 * Fictional brand and text only.
 */

const getDb = useTestDatabase();
const CLEAN = 'Pipes by outside walls freeze first. Wrap them before the cold snap.';
const TZ = 'America/Argentina/Buenos_Aires';
const limits = await loadPlatformLimits();

async function setup(start = '2026-01-13T12:05:00Z') {
  const db = getDb();
  const b = await brand(db);
  let clock = new Date(start);
  const store = createPgPublicationStore(db);
  const posting = createManualPosting({ store, now: () => clock });
  const files = new Map<string, Buffer>();

  const post = async (
    options: {
      platform?: Platform;
      format?: PostFormat;
      at?: string | null;
      content?: Partial<PostContent>;
    } = {},
  ) => {
    const topic = await approvedTopic(db, b.id);
    const created = await createPost(db, {
      topicId: topic.id,
      platform: options.platform ?? 'x',
      format: options.format ?? 'text',
      content: { text: CLEAN, media: [], ...options.content },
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
    return { id: created.id, versionId: version.id, topicId: topic.id };
  };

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
    for (let i = 0; i < count; i++) {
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
      timeZone: TZ,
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
    files,
    setNow: (iso: string) => {
      clock = new Date(iso);
    },
  };
}

// 18:30 in Buenos Aires (UTC-3) on 2026-01-13.
const AT_1830 = '2026-01-13T21:30:00.000Z';

describeWithDb('scheduled in the platform’s own tool, on Postgres', () => {
  it('marks it as scheduled at the time set there, then asks to confirm it with its link', async () => {
    const { app, db, post, setNow } = await setup();
    const p = await post();
    const res = await app.inject({
      method: 'POST',
      url: `/posts/${p.id}/scheduled`,
      payload: { versionId: p.versionId, scheduledBy: 'Ana', date: '2026-01-13', time: '18:30' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().event).toMatchObject({ kind: 'scheduled', scheduledFor: AT_1830, by: 'Ana' });
    expect(res.json().post).toMatchObject({
      status: 'scheduled',
      scheduledAt: AT_1830,
      scheduledElsewhere: { versionId: p.versionId, scheduledFor: AT_1830, by: 'Ana' },
    });

    const before = await app.inject({ method: 'GET', url: '/to-post?days=7' });
    expect(before.json().items).toMatchObject([
      { postId: p.id, state: 'scheduled_elsewhere', scheduledElsewhere: { by: 'Ana' } },
    ]);
    // The kit no longer offers to schedule it again.
    const kit = await app.inject({ method: 'GET', url: `/posts/${p.id}/kit` });
    expect(kit.json()).toMatchObject({ canSchedule: false, ready: true });

    setNow('2026-01-13T21:31:00Z');
    const due = await app.inject({ method: 'GET', url: '/to-post?days=7' });
    expect(due.json().items).toMatchObject([{ postId: p.id, state: 'to_confirm' }]);

    // Confirmed with its link, through the existing link check.
    const wrong = await app.inject({
      method: 'POST',
      url: `/posts/${p.id}/posted`,
      payload: { versionId: p.versionId, postedBy: 'Ana', permalink: 'https://evil.example/x' },
    });
    expect(wrong.statusCode).toBe(400);
    const ok = await app.inject({
      method: 'POST',
      url: `/posts/${p.id}/posted`,
      payload: {
        versionId: p.versionId,
        postedBy: 'Ana',
        permalink: 'https://x.com/acme/status/7',
      },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().post).toMatchObject({ status: 'published' });
    expect((await app.inject({ method: 'GET', url: '/to-post?days=7' })).json().items).toEqual([]);

    // Undoing the confirmation puts it back to be confirmed, still scheduled there.
    const undo = await app.inject({
      method: 'POST',
      url: `/posts/${p.id}/posted/undo`,
      payload: { by: 'Ana', reason: 'Not up yet' },
    });
    expect(undo.statusCode).toBe(200);
    expect(undo.json().post).toMatchObject({ status: 'scheduled', scheduledAt: AT_1830 });
    expect(
      (await app.inject({ method: 'GET', url: '/to-post?days=7' })).json().items,
    ).toMatchObject([{ postId: p.id, state: 'to_confirm' }]);
    expect(
      (await db.selectFrom('manual_posting_events').select('kind').orderBy('at').execute()).map(
        (e) => e.kind,
      ),
    ).toEqual(['scheduled', 'posted', 'undone']);
  });

  it('refuses a past time, a second schedule, a stale or unapproved version', async () => {
    const { app, db, post } = await setup();
    const p = await post();
    const mark = (body: Record<string, unknown>) =>
      app.inject({ method: 'POST', url: `/posts/${p.id}/scheduled`, payload: body });
    const base = { versionId: p.versionId, scheduledBy: 'Ana', date: '2026-01-13' };
    // 09:00 in Buenos Aires is 12:00Z, before the clock's 12:05Z.
    expect((await mark({ ...base, time: '09:00' })).statusCode).toBe(400);
    expect((await mark({ ...base, date: '2026-09-01', time: '10:00' })).statusCode).toBe(400);
    expect((await mark({ ...base, time: '25:00' })).statusCode).toBe(400);
    expect((await mark({ ...base, time: '18:30' })).statusCode).toBe(200);
    const again = await mark({ ...base, time: '19:30' });
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toMatch(/already marked as scheduled/);

    const q = await post();
    await addVersion(db, {
      postId: q.id,
      content: { text: `${CLEAN} Now.`, media: [] },
      createdBy: 'ana',
    });
    const stale = await app.inject({
      method: 'POST',
      url: `/posts/${q.id}/scheduled`,
      payload: { ...base, versionId: q.versionId, time: '18:30' },
    });
    expect(stale.statusCode).toBe(409);
  });

  it('undoes within 10 minutes back to the earlier time, then only "not posted" clears it', async () => {
    const { app, db, post, setNow } = await setup();
    const p = await post();
    await app.inject({
      method: 'POST',
      url: `/posts/${p.id}/scheduled`,
      payload: { versionId: p.versionId, scheduledBy: 'Ana', date: '2026-01-13', time: '18:30' },
    });
    const history = await app.inject({ method: 'GET', url: `/posts/${p.id}/posting-history` });
    expect(history.json().scheduleUndoUntil).toBe('2026-01-13T12:15:00.000Z');

    setNow('2026-01-13T12:10:00Z');
    const undo = await app.inject({
      method: 'POST',
      url: `/posts/${p.id}/scheduled/undo`,
      payload: { by: 'Ana', reason: 'Wrong day' },
    });
    expect(undo.statusCode).toBe(200);
    expect(undo.json().post).toMatchObject({
      status: 'scheduled',
      scheduledAt: '2026-01-13T12:00:00.000Z',
      scheduledElsewhere: null,
    });

    // Once more, and too late to undo.
    await app.inject({
      method: 'POST',
      url: `/posts/${p.id}/scheduled`,
      payload: { versionId: p.versionId, scheduledBy: 'Ana', date: '2026-01-13', time: '18:30' },
    });
    setNow('2026-01-13T12:21:00Z');
    const late = await app.inject({
      method: 'POST',
      url: `/posts/${p.id}/scheduled/undo`,
      payload: { by: 'Ana', reason: 'Wrong day' },
    });
    expect(late.statusCode).toBe(409);
    expect(late.json().error).toMatch(/not posted/);
    // Straight to the table: refused by the database too.
    await expect(
      db.deleteFrom('external_schedules').where('post_id', '=', p.id).execute(),
    ).rejects.toMatchObject({ code: '23514' });

    const notPosted = await app.inject({
      method: 'POST',
      url: `/posts/${p.id}/not-posted`,
      payload: { by: 'Ana', reason: 'Removed it from Business Suite' },
    });
    expect(notPosted.statusCode).toBe(200);
    expect(notPosted.json().post).toMatchObject({
      status: 'draft',
      scheduledAt: null,
      scheduledElsewhere: null,
    });
    expect(await db.selectFrom('external_schedules').selectAll().execute()).toEqual([]);
  });

  it('is an approved post posted by hand only', async () => {
    const { app, db, post, brandId } = await setup('2026-01-13T12:00:00Z');
    await db
      .insertInto('platform_connections')
      .values({ brand_id: brandId, platform: 'facebook', mode: 'api', credential_id: null })
      .execute();
    const api = await post({ platform: 'facebook', at: '2026-01-13T11:00:00Z' });
    const res = await app.inject({
      method: 'POST',
      url: `/posts/${api.id}/scheduled`,
      payload: { versionId: api.versionId, scheduledBy: 'Ana', date: '2026-01-13', time: '18:30' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/API/);
  });

  it('holds the rules in the database: event, approved latest version, immutable, post pinned', async () => {
    const { db, posting, post, brandId } = await setup();
    const p = await post();
    const row = {
      post_id: p.id,
      brand_id: brandId,
      post_version_id: p.versionId,
      platform: 'x' as const,
      scheduled_for: new Date(AT_1830),
      scheduled_by: 'Ana',
      marked_at: new Date('2026-01-13T12:05:00Z'),
      previous_at: null,
    };
    // No `scheduled` event in this transaction: refused.
    await expect(db.insertInto('external_schedules').values(row).execute()).rejects.toMatchObject({
      code: '23514',
    });
    // An event, but for an unapproved latest version: refused.
    const q = await post();
    const v2 = await addVersion(db, {
      postId: q.id,
      content: { text: `${CLEAN} Now.`, media: [] },
      createdBy: 'ana',
    });
    await expect(
      db.transaction().execute(async (trx) => {
        await trx
          .insertInto('manual_posting_events')
          .values({
            brand_id: brandId,
            post_id: q.id,
            post_version_id: v2.id,
            publication_id: null,
            kind: 'scheduled',
            actor: 'Ana',
            reason: null,
            permalink: null,
            scheduled_for: new Date(AT_1830),
            at: row.marked_at,
          })
          .execute();
        await trx
          .insertInto('external_schedules')
          .values({ ...row, post_id: q.id, post_version_id: v2.id })
          .execute();
      }),
    ).rejects.toMatchObject({ code: '23514' });
    // A `scheduled` event needs its time; a `posted` one cannot carry one.
    await expect(
      db
        .insertInto('manual_posting_events')
        .values({
          brand_id: brandId,
          post_id: p.id,
          post_version_id: p.versionId,
          publication_id: null,
          kind: 'scheduled',
          actor: 'Ana',
          reason: null,
          permalink: null,
          at: row.marked_at,
        })
        .execute(),
    ).rejects.toMatchObject({ code: '23514' });

    await posting.markScheduled(
      p.id,
      { versionId: p.versionId, scheduledBy: 'Ana', date: '2026-01-13', time: '18:30' },
      TZ,
    );
    await expect(
      db
        .updateTable('external_schedules')
        .set({ scheduled_for: new Date('2026-01-14T21:30:00Z') })
        .where('post_id', '=', p.id)
        .execute(),
    ).rejects.toMatchObject({ code: '23001' });
    // The post stays at that time: moving, unscheduling or editing it is refused.
    await expect(
      schedulePost(db, { postId: p.id, scheduledAt: '2026-01-14T12:00:00Z' }),
    ).rejects.toMatchObject({ code: 'conflict' });
    await expect(unschedulePost(db, p.id)).rejects.toMatchObject({ code: 'conflict' });
    await expect(
      db
        .updateTable('posts')
        .set({ scheduled_at: new Date('2026-01-14T12:00:00Z') })
        .where('id', '=', p.id)
        .execute(),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      addVersion(db, { postId: p.id, content: { text: 'x', media: [] }, createdBy: 'ana' }),
    ).rejects.toThrow(/scheduled on x/);
    expect((await getPost(db, p.id))?.status).toBe('scheduled');

    // Deleting the brand takes its schedules with it.
    await db.deleteFrom('brands').where('id', '=', brandId).execute();
    expect(await db.selectFrom('external_schedules').selectAll().execute()).toEqual([]);
  });
});

describeWithDb('download all for this week, on Postgres', () => {
  it('zips the week per day, post and platform, with a text file per post', async () => {
    const { app, post, render } = await setup('2026-01-12T09:00:00Z');
    const carousel = await post({
      platform: 'instagram',
      format: 'carousel',
      at: '2026-01-13T21:30:00Z',
      content: {
        text: 'Three spots where pipes freeze first.',
        mediaPlan: {
          templateId: null,
          slots: [{ slot: 'cover', source: 'none', query: null, prompt: null, alt: 'A pipe' }],
        },
      } as Partial<PostContent>,
    });
    await render(carousel.id, carousel.versionId, 2);
    const thread = ['Pipes freeze first by outside walls.', 'Wrap them in foam.'];
    const x = await post({
      platform: 'x',
      at: '2026-01-15T12:00:00Z',
      content: { text: thread.join('\n\n---\n\n'), thread },
    });
    // Next week: not in this zip.
    await post({ at: '2026-01-20T12:00:00Z' });

    const res = await app.inject({
      method: 'GET',
      url: '/to-post/week-archive?weekStart=2026-01-12',
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.headers['content-disposition']).toBe(
      'attachment; filename="posts-week-2026-01-12.zip"',
    );
    const entries = readStoredZip(res.rawPayload);
    const names = entries.map((e) => e.name);
    const c8 = carousel.id.slice(0, 8);
    const x8 = x.id.slice(0, 8);
    expect(names).toEqual([
      'week-2026-01-12/README.txt',
      `week-2026-01-12/2026-01-13-tue/1830-keep-pipes-from-freezing/instagram-carousel-${c8}/text.txt`,
      `week-2026-01-12/2026-01-13-tue/1830-keep-pipes-from-freezing/instagram-carousel-${c8}/2026-01-13-instagram-carousel-${c8}-v1-slide-01.png`,
      `week-2026-01-12/2026-01-13-tue/1830-keep-pipes-from-freezing/instagram-carousel-${c8}/2026-01-13-instagram-carousel-${c8}-v1-slide-02.png`,
      `week-2026-01-12/2026-01-15-thu/0900-keep-pipes-from-freezing/x-text-${x8}/text.txt`,
    ]);
    for (const name of names) {
      expect(name).toMatch(/^[a-z0-9][a-z0-9./-]*(README\.txt)?$/);
      expect(name.length).toBeLessThanOrEqual(180);
    }
    expect(entries[2]?.data.toString()).toBe('png-0');
    expect(entries[3]?.data.toString()).toBe('png-1');
    const carouselText = entries[1]?.data.toString() ?? '';
    expect(carouselText).toContain(
      'Instagram carousel, 2026-01-13 18:30 (America/Argentina/Buenos_Aires)',
    );
    expect(carouselText).toContain('== Caption ==\r\nThree spots where pipes freeze first.');
    expect(carouselText).toContain('== Alt text (cover) ==\r\nA pipe');
    const xText = entries[4]?.data.toString() ?? '';
    expect(xText).toContain('== Post 1 of 2 ==\r\nPipes freeze first by outside walls.');
    expect(xText).toContain('== Post 2 of 2 ==\r\nWrap them in foam.');
    expect(xText).toContain('Post it from: https://x.com/intent/tweet');
    const readme = entries[0]?.data.toString() ?? '';
    expect(readme).toContain('2026-01-13 18:30  Instagram carousel');
    expect(readme).toContain('2026-01-15 09:00  X text');

    expect(
      (await app.inject({ method: 'GET', url: '/to-post/week-archive?weekStart=2026-01-13' }))
        .statusCode,
    ).toBe(400);
    expect(
      (await app.inject({ method: 'GET', url: '/to-post/week-archive?weekStart=2026-02-02' }))
        .statusCode,
    ).toBe(404);
  });

  it('answers 404, not a cut zip, when a rendered file is missing', async () => {
    const { app, post, render, files } = await setup('2026-01-12T09:00:00Z');
    const p = await post({ platform: 'instagram', format: 'carousel', at: '2026-01-13T21:30:00Z' });
    await render(p.id, p.versionId, 2);
    files.clear();
    const res = await app.inject({
      method: 'GET',
      url: '/to-post/week-archive?weekStart=2026-01-12',
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatch(/missing/);
  });
});

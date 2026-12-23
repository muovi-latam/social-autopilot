import { describe, expect, it } from 'vitest';
import type { MemoryPost } from '../memoryPublicationStore.js';
import {
  createMemoryPublicationStore,
  createMemoryReminderStore,
} from '../memoryPublicationStore.js';
import { createManualPosting, reminderState } from '../manual.js';
import {
  REMINDER_EVENT,
  reminderPayload,
  reminderRequest,
  sendDueReminders,
  signReminder,
  verifyReminderSignature,
} from '../reminders.js';

/** Fictional data only. */
const BRAND = '55555555-6666-4777-8888-999999999999';
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SECRET = 'a-test-secret-that-is-long-enough-123';
const TEXT = 'SECRET-LOOKING POST TEXT that must never leave';

function seedPost(overrides: Partial<MemoryPost> & { n: number }): MemoryPost {
  const { n, ...rest } = overrides;
  return {
    postId: uuid(n),
    brandId: BRAND,
    platform: 'x',
    format: 'text',
    status: 'scheduled',
    scheduledAt: new Date('2026-01-13T12:00:00Z'),
    publishedAt: null,
    manual: true,
    latestVersionId: uuid(100 + n),
    latestVersionNumber: 1,
    latestApproved: true,
    blockingReasons: [],
    topicTitle: 'Keep pipes from freezing',
    text: TEXT,
    ...rest,
  };
}

function setup(start = '2026-01-13T12:05:00Z') {
  let clock = new Date(start);
  const store = createMemoryPublicationStore();
  const posting = createManualPosting({ store, now: () => clock });
  return {
    store,
    posting,
    setNow: (iso: string) => {
      clock = new Date(iso);
    },
  };
}

const codeOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code ?? (error as Error).name;
  }
  throw new Error('expected a refusal');
};

describe('mark as posted', () => {
  it('records a manual publication and moves the post to published', async () => {
    const { store, posting } = setup();
    store.seed(seedPost({ n: 1 }));
    const publication = await posting.markPosted(uuid(1), {
      versionId: uuid(101),
      postedBy: 'Ana',
      permalink: 'https://x.com/acme/status/123',
    });
    expect(publication).toMatchObject({
      postVersionId: uuid(101),
      mode: 'manual',
      status: 'published',
      publishedBy: 'Ana',
      permalink: 'https://x.com/acme/status/123',
      publishedAt: '2026-01-13T12:05:00.000Z',
    });
    expect(store.post(uuid(1))?.status).toBe('published');
    expect(store.events()).toMatchObject([
      { kind: 'posted', by: 'Ana', permalink: 'https://x.com/acme/status/123', reason: null },
    ]);
    expect(
      await codeOf(posting.markPosted(uuid(1), { versionId: uuid(101), postedBy: 'Ana' })),
    ).toBe('conflict');
  });

  it('refuses a post that its platform publishes through the API', async () => {
    const { store, posting } = setup();
    store.seed(seedPost({ n: 1, platform: 'instagram', manual: false }));
    expect(
      await codeOf(posting.markPosted(uuid(1), { versionId: uuid(101), postedBy: 'Ana' })),
    ).toBe('conflict');
    expect(await codeOf(posting.notPosted(uuid(1), { by: 'Ana', reason: 'No' }))).toBe('conflict');
    expect(store.publications()).toEqual([]);
    expect(store.post(uuid(1))?.status).toBe('scheduled');
  });

  it('refuses an unapproved, a stale or a blocked version, and a draft post', async () => {
    const { store, posting } = setup();
    store.seed(seedPost({ n: 1, latestApproved: false, status: 'approved' }));
    store.seed(seedPost({ n: 2, latestVersionId: uuid(202), latestVersionNumber: 2 }));
    store.seed(seedPost({ n: 3, blockingReasons: ['render: no finished render'] }));
    store.seed(seedPost({ n: 4, status: 'draft' }));
    expect(
      await codeOf(posting.markPosted(uuid(1), { versionId: uuid(101), postedBy: 'Ana' })),
    ).toBe('not_approved');
    // Version 1 was approved, but the post is now at version 2.
    expect(
      await codeOf(posting.markPosted(uuid(2), { versionId: uuid(102), postedBy: 'Ana' })),
    ).toBe('conflict');
    expect(
      await codeOf(posting.markPosted(uuid(3), { versionId: uuid(103), postedBy: 'Ana' })),
    ).toBe('blocked');
    expect(
      await codeOf(posting.markPosted(uuid(4), { versionId: uuid(104), postedBy: 'Ana' })),
    ).toBe('not_approved');
    expect(store.publications()).toEqual([]);
    expect(store.events()).toEqual([]);
    expect([1, 2, 3, 4].map((n) => store.post(uuid(n))?.status)).toEqual([
      'approved',
      'scheduled',
      'scheduled',
      'draft',
    ]);
  });

  it('refuses a permalink off the platform domain, and a missing name', async () => {
    const { store, posting } = setup();
    store.seed(seedPost({ n: 1, platform: 'linkedin' }));
    expect(
      await codeOf(
        posting.markPosted(uuid(1), {
          versionId: uuid(101),
          postedBy: 'Ana',
          permalink: 'https://x.com/acme/status/1',
        }),
      ),
    ).toBe('invalid');
    expect(
      await codeOf(
        posting.markPosted(uuid(1), {
          versionId: uuid(101),
          postedBy: 'Ana',
          permalink: 'https://linkedin.com.example.net/post',
        }),
      ),
    ).toBe('invalid');
    expect(await codeOf(posting.markPosted(uuid(1), { versionId: uuid(101), postedBy: ' ' }))).toBe(
      'ZodError',
    );
    expect(store.publications()).toEqual([]);
  });
});

describe('undo and not posted', () => {
  it('undoes within 10 minutes, with a reason, back to scheduled', async () => {
    const { store, posting, setNow } = setup();
    store.seed(seedPost({ n: 1 }));
    await posting.markPosted(uuid(1), { versionId: uuid(101), postedBy: 'Ana' });
    expect((await posting.history(uuid(1))).undoUntil).toBe('2026-01-13T12:15:00.000Z');
    expect(await codeOf(posting.undo(uuid(1), { by: 'Ana', reason: '' }))).toBe('ZodError');
    setNow('2026-01-13T12:14:59Z');
    const undone = await posting.undo(uuid(1), {
      by: 'Ana',
      reason: 'Posted on the wrong account',
    });
    expect(undone).toMatchObject({ status: 'queued', mode: 'manual', publishedAt: null });
    expect(store.post(uuid(1))).toMatchObject({ status: 'scheduled', publishedAt: null });
    const { events, undoUntil } = await posting.history(uuid(1));
    expect(undoUntil).toBeNull();
    expect(events.map((e) => [e.kind, e.by, e.reason])).toEqual([
      ['undone', 'Ana', 'Posted on the wrong account'],
      ['posted', 'Ana', null],
    ]);
    expect(await codeOf(posting.undo(uuid(1), { by: 'Ana', reason: 'again' }))).toBe('conflict');
    // Posted again later: the same publication is published again, one row per version.
    setNow('2026-01-13T12:30:00Z');
    await posting.markPosted(uuid(1), { versionId: uuid(101), postedBy: 'Bo' });
    expect(store.publications()).toHaveLength(1);
    expect(store.publications()[0]).toMatchObject({ status: 'published', publishedBy: 'Bo' });
  });

  it('refuses an undo after the window', async () => {
    const { store, posting, setNow } = setup();
    store.seed(seedPost({ n: 1, scheduledAt: null, status: 'approved' }));
    await posting.markPosted(uuid(1), { versionId: uuid(101), postedBy: 'Ana' });
    setNow('2026-01-13T12:15:01Z');
    expect(await codeOf(posting.undo(uuid(1), { by: 'Ana', reason: 'late' }))).toBe('conflict');
    expect((await posting.history(uuid(1))).undoUntil).toBeNull();
    expect(store.post(uuid(1))?.status).toBe('published');
  });

  it('an undone post without a time goes back to approved', async () => {
    const { store, posting } = setup();
    store.seed(seedPost({ n: 1, scheduledAt: null, status: 'approved' }));
    await posting.markPosted(uuid(1), { versionId: uuid(101), postedBy: 'Ana' });
    await posting.undo(uuid(1), { by: 'Ana', reason: 'Not yet' });
    expect(store.post(uuid(1))?.status).toBe('approved');
  });

  it('not posted needs a reason, and sends the post back to draft, off the schedule', async () => {
    const { store, posting } = setup();
    store.seed(seedPost({ n: 1 }));
    expect(await codeOf(posting.notPosted(uuid(1), { by: 'Ana' }))).toBe('ZodError');
    const record = await posting.notPosted(uuid(1), { by: 'Ana', reason: 'The offer ended' });
    expect(record).toMatchObject({
      kind: 'not_posted',
      publicationId: null,
      by: 'Ana',
      reason: 'The offer ended',
    });
    expect(store.publications()).toEqual([]);
    expect(store.post(uuid(1))).toMatchObject({ status: 'draft', scheduledAt: null });
    expect(await codeOf(posting.notPosted(uuid(1), { by: 'Ana', reason: 'again' }))).toBe(
      'conflict',
    );
  });
});

describe('the queue', () => {
  it('lists scheduled, approved, clear posts by time, with their reminder state', async () => {
    const { store, posting } = setup('2026-01-13T12:00:00Z');
    store.seed(
      seedPost({ n: 1, scheduledAt: new Date('2026-01-14T09:00:00Z'), platform: 'youtube' }),
    );
    store.seed(seedPost({ n: 2, scheduledAt: new Date('2026-01-13T09:00:00Z'), platform: 'x' }));
    store.seed(
      seedPost({ n: 3, scheduledAt: new Date('2026-01-13T11:30:00Z'), platform: 'tiktok' }),
    );
    store.seed(
      seedPost({ n: 4, scheduledAt: new Date('2026-01-13T11:30:00Z'), platform: 'linkedin' }),
    );
    store.seed(seedPost({ n: 5, latestApproved: false }));
    store.seed(seedPost({ n: 6, blockingReasons: ['x'] }));
    store.seed(seedPost({ n: 7, status: 'approved' }));
    store.seed(seedPost({ n: 8, scheduledAt: new Date('2026-03-01T09:00:00Z') }));
    const { items } = await posting.queue(BRAND, 14);
    expect(items.map((i) => [i.postId, i.platform, i.state])).toEqual([
      [uuid(2), 'x', 'overdue'],
      [uuid(4), 'linkedin', 'due'],
      [uuid(3), 'tiktok', 'due'],
      [uuid(1), 'youtube', 'upcoming'],
    ]);
    expect(items[0]?.excerpt).toBe(TEXT);
  });

  it('leaves out posts that their platform publishes through the API', async () => {
    const store = createMemoryPublicationStore();
    const posting = createManualPosting({ store, now: () => new Date('2026-01-13T12:00:00Z') });
    store.seed(seedPost({ n: 1, platform: 'instagram', manual: false }));
    store.seed(seedPost({ n: 2, platform: 'x' }));
    expect((await posting.queue(BRAND, 14)).items.map((i) => i.platform)).toEqual(['x']);
  });

  it('reminder states', () => {
    const at = new Date('2026-01-13T12:00:00Z');
    expect(reminderState(at, new Date('2026-01-13T11:59:59Z'))).toBe('upcoming');
    expect(reminderState(at, at)).toBe('due');
    expect(reminderState(at, new Date('2026-01-13T13:00:00Z'))).toBe('due');
    expect(reminderState(at, new Date('2026-01-13T13:00:01Z'))).toBe('overdue');
  });
});

describe('the reminder webhook', () => {
  it('carries only the post id, platform, time and app link, signed', () => {
    const payload = reminderPayload({
      postId: uuid(1),
      platform: 'x',
      scheduledAt: new Date('2026-01-13T12:00:00Z'),
      appUrl: 'https://social.example.com/',
    });
    expect(payload).toEqual({
      event: REMINDER_EVENT,
      postId: uuid(1),
      platform: 'x',
      scheduledAt: '2026-01-13T12:00:00.000Z',
      url: `https://social.example.com/#/to-post?post=${uuid(1)}`,
    });
    const now = new Date('2026-01-13T12:00:30Z');
    const request = reminderRequest({
      webhookUrl: 'https://hooks.example.com/r',
      secret: SECRET,
      payload,
      now,
    });
    const { headers, body } = request.init;
    expect(body).not.toContain(TEXT);
    expect(headers['x-social-autopilot-timestamp']).toBe('1768305630');
    expect(headers['x-social-autopilot-signature']).toBe(signReminder(SECRET, 1768305630, body));
    expect(headers['x-social-autopilot-signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(JSON.stringify(headers)).not.toContain(SECRET);
    const verify = (overrides: Partial<Parameters<typeof verifyReminderSignature>[0]>) =>
      verifyReminderSignature({
        secret: SECRET,
        timestamp: headers['x-social-autopilot-timestamp'] ?? '',
        signature: headers['x-social-autopilot-signature'] ?? '',
        body,
        now,
        ...overrides,
      });
    expect(verify({})).toBe(true);
    expect(verify({ body: body.replace('"x"', '"youtube"') })).toBe(false);
    expect(verify({ secret: `${SECRET}x` })).toBe(false);
    expect(verify({ now: new Date('2026-01-13T12:06:00Z') })).toBe(false);
  });

  it('sends each due post once, retries a failure, and skips upcoming ones', async () => {
    const { store, posting, setNow } = setup('2026-01-13T12:01:00Z');
    store.seed(seedPost({ n: 1, scheduledAt: new Date('2026-01-13T12:00:00Z') }));
    store.seed(seedPost({ n: 2, scheduledAt: new Date('2026-01-13T15:00:00Z') }));
    const reminders = createMemoryReminderStore();
    const calls: { url: string; body: string }[] = [];
    let fail = true;
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: String(init.body) });
      return new Response(null, { status: fail ? 500 : 204 });
    }) as unknown as typeof fetch;
    let clock = new Date('2026-01-13T12:01:00Z');
    const sweep = () =>
      sendDueReminders({
        brandId: BRAND,
        posting,
        reminders,
        webhookUrl: 'https://hooks.example.com/r',
        secret: SECRET,
        appUrl: 'https://social.example.com',
        fetch: fakeFetch,
        now: () => clock,
      });
    expect(await sweep()).toBe(0); // failed (500)
    expect(await sweep()).toBe(0); // not retried within a minute
    fail = false;
    clock = new Date('2026-01-13T12:02:30Z');
    setNow('2026-01-13T12:02:30Z');
    expect(await sweep()).toBe(1);
    expect(await sweep()).toBe(0); // sent once
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => !c.body.includes(TEXT) && c.body.includes(uuid(1)))).toBe(true);
    expect(calls.some((c) => c.body.includes(uuid(2)))).toBe(false);
  });

  it('sends nothing without a URL or a secret', async () => {
    const { store, posting } = setup();
    store.seed(seedPost({ n: 1 }));
    const fakeFetch = (async () => {
      throw new Error('no call expected');
    }) as unknown as typeof fetch;
    const base = {
      brandId: BRAND,
      posting,
      reminders: createMemoryReminderStore(),
      appUrl: 'https://social.example.com',
      fetch: fakeFetch,
    };
    expect(await sendDueReminders({ ...base, webhookUrl: null, secret: SECRET })).toBe(0);
    expect(
      await sendDueReminders({ ...base, webhookUrl: 'https://h.example.com', secret: null }),
    ).toBe(0);
  });
});

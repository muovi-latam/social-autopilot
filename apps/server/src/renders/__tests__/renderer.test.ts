import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { MediaSlotPlan, PostContent, RenderSet } from '@social-autopilot/core';
import type {
  Budget,
  ImageModel,
  ImageRequest,
  SpeechModel,
  VideoJob,
  VideoModel,
  VideoPoll,
} from '@social-autopilot/llm';
import { BudgetRefusedError, ContentPolicyError } from '@social-autopilot/llm';
import { hasFfmpeg } from '@social-autopilot/render';
import { describeWithDb, useTestDatabase } from '../../__tests__/helpers/db.js';
import { buildApp } from '../../app.js';
import type { BudgetPolicy } from '../../config.js';
import { createStoreBudget } from '../../llm/budget.js';
import { createMediaLibrary } from '../../media/library.js';
import type { MediaLibrary } from '../../media/library.js';
import { createLocalMediaStore } from '../../media/localStore.js';
import { mp4, png } from '../../media/__tests__/files.js';
import { loadExampleKit } from '../../planner/__tests__/fixtures.js';
import { createRepository } from '../../repository.js';
import type { Runtime } from '../../runtime.js';
import { addVersion, createPost, getMediaItem, getPost } from '../../store/index.js';
import { approvedTopic, brand } from '../../store/__tests__/fixtures.js';
import type { RenderModels } from '../renderer.js';
import { createRenderer } from '../renderer.js';

/**
 * The render worker against Postgres, with the real renderer (deterministic, fast) and stubbed
 * image, video and voice models: no network, no paid call. Fictional brand and data only.
 */

const getDb = useTestDatabase();

/** Narrows away null and undefined, failing the test when the value is missing. */
function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('expected a value');
  return value;
}
let dir: string;
const ffmpeg = await hasFfmpeg();

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sa-renders-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const POLICY: BudgetPolicy = { weeklyCapUsd: 5, aiEnabled: true, disabledSteps: [] };
const IMAGE_USD = 0.04;
const VIDEO_USD = 0.5;

/** An image model that goes through the budget like an adapter: reserve, then settle or release. */
function stubImage(budget: Budget, behaviour: 'ok' | 'policy' = 'ok', bytes?: Buffer) {
  const calls: ImageRequest[] = [];
  const model: ImageModel = {
    provider: 'openai',
    model: 'stub-image',
    async generate(request) {
      calls.push(request);
      const reserved = await budget.reserve({
        step: 'render',
        estimateUsd: IMAGE_USD,
        provider: 'openai',
        model: 'stub-image',
      });
      if (!reserved.ok) {
        throw new BudgetRefusedError('openai', 'render', reserved.reason, reserved.message);
      }
      const reservation = { ...reserved, step: 'render' as const, estimateUsd: IMAGE_USD };
      if (behaviour === 'policy') {
        await budget.release(reservation);
        throw new ContentPolicyError('openai: moderation_blocked', { provider: 'openai' });
      }
      await budget.settle(reservation, {
        step: 'render',
        provider: 'openai',
        model: 'stub-image',
        units: 1,
        unit: 'images',
        usd: IMAGE_USD,
      });
      const data = bytes ?? (await png(64, 80, '#aa3355'));
      return {
        kind: 'generated',
        images: [{ mimeType: 'image/png', data: data.toString('base64') }],
        model: 'stub-image',
        costUsd: IMAGE_USD,
        label: { aiGenerated: true, provider: 'openai', model: 'stub-image' },
      };
    },
  };
  return { model, calls };
}

/**
 * A job-based video model: `submit` reserves, the first poll is pending, the next is done and
 * settles. Like the adapters, it remembers closed reservations only in its own memory, so a new
 * instance is a restarted process.
 */
function stubVideo(budget: Budget, clip: Buffer) {
  const stats = { submits: 0, polls: 0, settles: 0 };
  const closed = new Set<string>();
  const model: VideoModel = {
    provider: 'runway',
    model: 'stub-video',
    async submit(request) {
      stats.submits++;
      const reserved = await budget.reserve({
        step: 'render',
        estimateUsd: VIDEO_USD,
        provider: 'runway',
        model: 'stub-video',
      });
      if (!reserved.ok) {
        throw new BudgetRefusedError('runway', 'render', reserved.reason, reserved.message);
      }
      return {
        provider: 'runway',
        model: 'stub-video',
        jobId: `job-${randomUUID()}`,
        reservation: { ...reserved, step: 'render', estimateUsd: VIDEO_USD },
        submittedAt: Date.now(),
        deadlineAt: Date.now() + request.deadlineMs,
        durationSeconds: request.durationSeconds,
        meta: { polls: '0' },
      };
    },
    async poll(job: VideoJob): Promise<VideoPoll> {
      stats.polls++;
      // The process that submitted the job sees it still running the first time.
      if (stats.submits > 0 && stats.polls === 1) return { status: 'pending' };
      if (!closed.has(job.reservation.reservationId)) {
        closed.add(job.reservation.reservationId);
        stats.settles++;
        await budget.settle(job.reservation, {
          step: 'render',
          provider: 'runway',
          model: 'stub-video',
          units: job.durationSeconds,
          unit: 'seconds',
          usd: VIDEO_USD,
        });
      }
      return {
        status: 'done',
        video: {
          kind: 'generated',
          videos: [{ mimeType: 'video/mp4', data: clip.toString('base64') }],
          model: 'stub-video',
          costUsd: VIDEO_USD,
          label: { aiGenerated: true, provider: 'runway', model: 'stub-video' },
        },
      };
    },
    async release(job) {
      await budget.release(job.reservation);
    },
    generate: async () => {
      throw new Error('not used');
    },
  };
  return { model, stats };
}

/** One second of silence, 16-bit mono PCM WAV: a voice track ffmpeg can read. */
function silenceWav(seconds = 1, rate = 16_000): Buffer {
  const samples = seconds * rate;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + samples * 2, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(samples * 2, 40);
  return Buffer.concat([header, Buffer.alloc(samples * 2)]);
}

function stubVoice(budget: Budget): { model: SpeechModel; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    model: {
      provider: 'elevenlabs',
      model: 'stub-voice',
      async generate(request) {
        calls.push(request.text);
        const reserved = await budget.reserve({
          step: 'render',
          estimateUsd: 0.01,
          provider: 'elevenlabs',
          model: 'stub-voice',
        });
        if (!reserved.ok) throw new Error(reserved.message);
        await budget.settle(
          { ...reserved, step: 'render', estimateUsd: 0.01 },
          {
            step: 'render',
            provider: 'elevenlabs',
            model: 'stub-voice',
            units: request.text.length,
            unit: 'characters',
            usd: 0.01,
          },
        );
        return {
          kind: 'generated',
          audio: { mimeType: 'audio/wav', data: silenceWav().toString('base64') },
          model: 'stub-voice',
          costUsd: 0.01,
          label: { aiGenerated: true, provider: 'elevenlabs', model: 'stub-voice' },
        };
      },
    },
  };
}

/** Writes a placeholder MP4 where ffmpeg would: for tests that are about the job, not the video. */
const fakeFfmpeg = async (args: readonly string[]) => {
  await writeFile(must(args.at(-1)), mp4());
};

interface Models {
  image?: ImageModel | null;
  video?: VideoModel | null;
  voice?: SpeechModel | null;
}

async function setup(options: { policy?: BudgetPolicy } = {}) {
  const db = getDb();
  const b = await brand(db);
  const kit = await loadExampleKit();
  const store = createLocalMediaStore(join(dir, randomUUID()));
  const media = createMediaLibrary({ db, store });
  const budget = createStoreBudget(db, options.policy ?? POLICY, b.id);
  const topic = await approvedTopic(db, b.id);

  const modelsOf = (m: Models): RenderModels => ({
    image: () => ({ model: m.image ?? null, problem: m.image ? null : 'not configured' }),
    video: () => ({ model: m.video ?? null, problem: m.video ? null : 'not configured' }),
    voice: () => ({ model: m.voice ?? null, problem: m.voice ? null : 'not configured' }),
  });
  const renderer = (
    m: Models = {},
    extra: {
      media?: Pick<MediaLibrary, 'read' | 'addGenerated'>;
      voiceId?: string | null;
      runFfmpeg?: (args: readonly string[]) => Promise<void>;
      leaseMs?: number;
    } = {},
  ) =>
    createRenderer({
      db,
      brand: { id: b.id },
      kit,
      models: modelsOf(m),
      media: extra.media ?? media,
      store,
      voiceId: extra.voiceId ?? null,
      ...(extra.runFfmpeg ? { runFfmpeg: extra.runFfmpeg } : {}),
      ...(extra.leaseMs ? { leaseMs: extra.leaseMs } : {}),
    });

  const post = (content: PostContent, platform: 'instagram' | 'facebook' = 'instagram') =>
    createPost(db, {
      topicId: topic.id,
      platform,
      format:
        content.mediaPlan?.templateId === 'tips-carousel'
          ? 'carousel'
          : content.mediaPlan?.templateId === 'short-video'
            ? 'video'
            : 'image',
      content,
      templateId: content.mediaPlan?.templateId ?? null,
      createdBy: 'drafter',
    });

  const latestRender = async (postId: string): Promise<RenderSet> =>
    must((await getPost(db, postId))?.renders[0]);

  return { db, brandId: b.id, media, store, budget, renderer, post, latestRender, kit };
}

const imageContent = (slot: MediaSlotPlan): PostContent => ({
  text: 'Wrap the pipes by outside walls before the cold snap.\n\n#winterprep',
  media: [],
  overlay: { headline: 'Wrap your pipes', subhead: 'Before the cold snap' },
  mediaPlan: { templateId: 'single-headline', slots: [slot] },
});

const generateSlot = (prompt = 'A pipe wrapped in grey foam insulation by a brick wall') => ({
  slot: 'image',
  source: 'generate' as const,
  query: null,
  prompt,
  alt: 'A pipe wrapped in foam insulation',
});

const costRows = (db: ReturnType<typeof getDb>) =>
  db.selectFrom('cost_entries').selectAll().where('step', '=', 'render').execute();

describeWithDb('render worker', () => {
  it('renders a library slot from the stored bytes, with no AI badge', async () => {
    const { media, renderer, post, latestRender, brandId } = await setup();
    const { item } = await media.upload(brandId, await png(600, 750, '#226688'), {
      uploadedBy: 'ana@example.com',
      alt: 'A pipe by a wall',
    });
    const created = await post(
      imageContent({
        slot: 'image',
        source: 'library',
        query: 'pipe',
        prompt: null,
        alt: 'A pipe by a wall',
        resolved: {
          mediaId: item.id,
          kind: 'image',
          source: 'own',
          score: 0.9,
          chosenBy: 'drafter',
        },
      }),
    );
    // Writing the version queued its render.
    expect(await latestRender(created.id)).toMatchObject({ status: 'queued', trigger: 'version' });

    const r = renderer();
    expect(await r.sweep()).toEqual({ polled: 0, rendered: 1 });
    const set = await latestRender(created.id);
    expect(set).toMatchObject({
      status: 'done',
      aiBadge: false,
      slots: [{ slot: 'image', status: 'library', mediaId: item.id, aiGenerated: false }],
      files: [{ kind: 'image', index: 0, mime: 'image/png', width: 1080, height: 1350 }],
    });
    expect(set.checks.map((c) => c.code)).not.toContain('missing_image');
    const file = must(await r.open(must(set.files[0]).id));
    const chunks: Buffer[] = [];
    for await (const chunk of file.body) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).subarray(1, 4).toString()).toBe('PNG');
    // Nothing left to do.
    expect(await r.sweep()).toEqual({ polled: 0, rendered: 0 });
  });

  it('generates a picture through the budget, saves it as ai_generated and draws the badge', async () => {
    const { db, budget, renderer, post, latestRender } = await setup();
    const image = stubImage(budget);
    const created = await post(imageContent(generateSlot()));
    const versionId = must(created.versions[0]).id;
    await renderer({ image: image.model }).sweep();

    expect(image.calls).toHaveLength(1);
    expect(must(image.calls[0]).prompt).toMatch(/^A pipe wrapped in grey foam/);
    expect(must(image.calls[0]).prompt).toMatch(/Do not depict any real or identifiable person/);
    expect(must(image.calls[0]).size.aspectRatio).toBe('4:5');

    const set = await latestRender(created.id);
    expect(set).toMatchObject({
      status: 'done',
      aiBadge: true,
      slots: [{ status: 'generated', aiGenerated: true, model: 'openai/stub-image' }],
    });
    const item = must(await getMediaItem(db, must(must(set.slots[0]).mediaId)));
    expect(item).toMatchObject({
      source: 'ai_generated',
      aiProvider: 'openai',
      aiModel: 'stub-image',
      peopleVisible: false,
      uploadedBy: 'renderer',
      alt: 'A pipe wrapped in foam insulation',
    });

    // Reserved, then settled once, against this version.
    const costs = await costRows(db);
    expect(costs).toHaveLength(1);
    expect(costs[0]).toMatchObject({ post_id: created.id, post_version_id: versionId });
    const open = await db
      .selectFrom('budget_reservations')
      .select('id')
      .where('settled_at', 'is', null)
      .where('released_at', 'is', null)
      .execute();
    expect(open).toEqual([]);
    const detail = must(await getPost(db, created.id));
    expect(must(detail.versions[0]).renderCostUsd).toBeCloseTo(IMAGE_USD);
  });

  it('leaves a slot unresolved with a check on a content-policy or budget refusal, never blank', async () => {
    const policyCase = await setup();
    const refusing = stubImage(policyCase.budget, 'policy');
    const a = await policyCase.post(imageContent(generateSlot()));
    await policyCase.renderer({ image: refusing.model }).sweep();
    const refused = await policyCase.latestRender(a.id);
    expect(refused.status).toBe('done');
    expect(refused.aiBadge).toBe(false);
    expect(refused.slots).toMatchObject([{ status: 'unresolved', mediaId: null }]);
    // The gap is shown, once: the refusal says why the picture is missing, and the renderer's
    // own "picture missing" for the same picture is not added on top.
    expect(refused.checks).toEqual([
      expect.objectContaining({
        code: 'generation_refused',
        where: 'image media',
        severity: 'error',
      }),
    ]);
    expect(await costRows(policyCase.db)).toEqual([]);

    const budgetCase = await setup({ policy: { ...POLICY, weeklyCapUsd: 0 } });
    const b = await budgetCase.post(imageContent(generateSlot()));
    await budgetCase.renderer({ image: stubImage(budgetCase.budget).model }).sweep();
    const overBudget = await budgetCase.latestRender(b.id);
    expect(overBudget.slots).toMatchObject([{ status: 'unresolved' }]);
    expect(overBudget.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'generation_refused',
          message: expect.stringMatching(/budget refused it \(over_budget\)/),
        }),
      ]),
    );
    const detail = must(await getPost(budgetCase.db, b.id));
    expect(must(detail.versions[0]).allChecks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: 'render', code: 'generation_refused' }),
      ]),
    );
    expect(must(detail.versions[0]).allChecks).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'missing_image' })]),
    );
  });

  it('refuses prompts for real, identifiable people without calling the model', async () => {
    const { budget, renderer, post, latestRender } = await setup();
    const image = stubImage(budget);
    const created = await post(imageContent(generateSlot('A portrait of our team smiling')));
    await renderer({ image: image.model }).sweep();
    expect(image.calls).toHaveLength(0);
    const set = await latestRender(created.id);
    expect(set.slots).toMatchObject([{ status: 'unresolved' }]);
    expect(set.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'generation_refused',
          message: expect.stringMatching(/never shows real, identifiable people/),
        }),
      ]),
    );
  });

  it('leaves a slot unresolved when the image step is none or missing', async () => {
    const { renderer, post, latestRender } = await setup();
    const none: ImageModel = {
      provider: 'none',
      model: 'none',
      generate: async () => ({ kind: 'no-generation', step: 'image', reason: 'off' }),
    };
    const created = await post(imageContent(generateSlot()));
    await renderer({ image: none }).sweep();
    const set = await latestRender(created.id);
    expect(set.slots).toMatchObject([{ status: 'unresolved' }]);
    expect(set.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'media_unresolved',
          message: expect.stringMatching(/generation is off/),
        }),
      ]),
    );
  });

  it('flags each missing carousel picture once (generation off), not twice', async () => {
    const { renderer, post, latestRender } = await setup();
    const none: ImageModel = {
      provider: 'none',
      model: 'none',
      generate: async () => ({ kind: 'no-generation', step: 'image', reason: 'off' }),
    };
    const slide = (n: number) => ({
      slot: `slide-${n}`,
      source: 'generate' as const,
      query: null,
      prompt: `A frozen hose bib, slide ${n}`,
      alt: `A frozen outdoor tap, slide ${n}`,
    });
    const created = await post({
      text: 'Frozen hose bibs: three checks before the cold snap.',
      media: [],
      slides: [
        { headline: 'Disconnect the hose', body: 'Water left inside freezes and splits the pipe.' },
        { headline: 'Shut the inside valve', body: 'Then open the tap outside to drain it.' },
        { headline: 'Cover the tap', body: 'A foam cover keeps the cold off.' },
      ],
      mediaPlan: { templateId: 'tips-carousel', slots: [slide(1), slide(2), slide(3)] },
    });
    await renderer({ image: none }).sweep();
    const set = await latestRender(created.id);
    expect(set.slots.map((s) => s.status)).toEqual(['unresolved', 'unresolved', 'unresolved']);
    const errors = set.checks.filter((c) => c.severity === 'error');
    // One cause, one flag: "No picture (slide-N media)", never also "Picture missing (slide-N)".
    expect(errors.map((c) => [c.code, c.where])).toEqual([
      ['media_unresolved', 'slide-1 media'],
      ['media_unresolved', 'slide-2 media'],
      ['media_unresolved', 'slide-3 media'],
    ]);
  });

  it('stores a video job, resumes it after a restart and settles it exactly once', async () => {
    const { db, media, budget, renderer, post, latestRender } = await setup();
    const clip = mp4();
    const created = await post({
      text: 'Is your boiler louder than last winter? Three checks.',
      media: [],
      overlay: { hook: 'Noisy boiler?' },
      script: [
        { say: 'Is your boiler louder than last winter?', onScreen: 'Noisy boiler?' },
        { say: 'Bleed the radiators first.', onScreen: null },
      ],
      mediaPlan: {
        templateId: 'short-video',
        slots: [
          {
            slot: 'beat-1',
            source: 'generate',
            query: null,
            prompt: 'Steam rising from a boiler pipe',
            alt: 'A boiler pipe',
          },
          { slot: 'beat-2', source: 'none', query: null, prompt: null, alt: null },
        ],
      },
    });

    // First process: submits the job and waits.
    const first = stubVideo(budget, clip);
    const firstRenderer = renderer({ video: first.model }, { runFfmpeg: fakeFfmpeg });
    expect(await firstRenderer.sweep()).toEqual({ polled: 0, rendered: 1 });
    expect(first.stats).toMatchObject({ submits: 1, polls: 0 });
    // Its next sweep finds the job still running: nothing to render yet.
    expect(await firstRenderer.sweep()).toEqual({ polled: 1, rendered: 0 });
    let set = await latestRender(created.id);
    expect(set.status).toBe('rendering');
    expect(set.slots).toMatchObject([
      { slot: 'beat-1', status: 'pending', kind: 'video' },
      { slot: 'beat-2', status: 'none' },
    ]);
    const [job] = await db.selectFrom('render_video_jobs').selectAll().execute();
    expect(must(job)).toMatchObject({ status: 'pending', slot_index: 0 });
    expect(must(job).job).toMatchObject({ provider: 'runway', model: 'stub-video' });

    // Second process: the job is done and settled, but saving the clip "crashes": the job
    // stays pending and nothing else changes.
    const second = stubVideo(budget, clip);
    const crashing: Pick<MediaLibrary, 'read' | 'addGenerated'> = {
      read: (id) => media.read(id),
      addGenerated: async () => {
        throw new Error('disk full');
      },
    };
    await renderer({ video: second.model }, { media: crashing, runFfmpeg: fakeFfmpeg }).sweep();
    expect(second.stats).toMatchObject({ polls: 1, settles: 1 });
    expect(await costRows(db)).toHaveLength(1);
    expect(
      (await db.selectFrom('render_video_jobs').select('status').execute()).map((j) => j.status),
    ).toEqual(['pending']);

    // Third process: polls again, the settle is a repeat and records nothing, the clip is saved
    // and the video is rendered.
    const third = stubVideo(budget, clip);
    const r = renderer({ video: third.model }, { runFfmpeg: fakeFfmpeg });
    expect(await r.sweep()).toEqual({ polled: 1, rendered: 1 });
    const costs = await costRows(db);
    expect(costs).toHaveLength(1);
    expect(Number(must(costs[0]).cost)).toBeCloseTo(VIDEO_USD);
    expect(must(costs[0]).post_version_id).toBe(must(created.versions[0]).id);
    set = await latestRender(created.id);
    expect(set).toMatchObject({
      status: 'done',
      aiBadge: true,
      slots: [
        { status: 'generated', kind: 'video', model: 'runway/stub-video' },
        { status: 'none' },
      ],
      files: [{ kind: 'video', mime: 'video/mp4', width: 1080, height: 1920 }],
    });
    const [finished] = await db.selectFrom('render_video_jobs').selectAll().execute();
    expect(must(finished)).toMatchObject({ status: 'done', media_id: must(set.slots[0]).mediaId });
    // A finished job is final, even for a write that skips the code.
    await expect(
      sql`update render_video_jobs set status = 'pending', finished_at = null`.execute(db),
    ).rejects.toThrow(/already done/);

    // Nothing is polled again.
    expect(await r.sweep()).toEqual({ polled: 0, rendered: 0 });
    expect(third.stats.polls).toBe(1);
  });

  it('never polls a video job from two workers at once, and takes it again when a worker dies mid-poll', async () => {
    const { db, budget, renderer, post, latestRender } = await setup();
    const clip = mp4();
    const created = await post({
      text: 'Is your boiler louder than last winter? Three checks.',
      media: [],
      overlay: { hook: 'Noisy boiler?' },
      script: [{ say: 'Is your boiler louder than last winter?', onScreen: 'Noisy boiler?' }],
      mediaPlan: {
        templateId: 'short-video',
        slots: [
          {
            slot: 'beat-1',
            source: 'generate',
            query: null,
            prompt: 'Steam rising from a boiler pipe',
            alt: 'A boiler pipe',
          },
        ],
      },
    });
    const first = stubVideo(budget, clip);
    expect(await renderer({ video: first.model }, { runFfmpeg: fakeFfmpeg }).sweep()).toEqual({
      polled: 0,
      rendered: 1,
    });

    // Worker A polls the job; the provider takes its time to answer. No transaction is open
    // meanwhile, so the database serves everyone else.
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    let polling!: () => void;
    const pollStarted = new Promise<void>((resolve) => (polling = resolve));
    const slow: VideoModel = {
      ...first.model,
      async poll() {
        polling();
        await answered;
        return { status: 'pending' };
      },
    };
    const a = renderer({ video: slow }, { runFfmpeg: fakeFfmpeg }).pollVideoJobs();
    await pollStarted;
    // Worker B, at the same time: the job is A's, there is nothing for B to poll.
    const b = stubVideo(budget, clip);
    expect(await renderer({ video: b.model }, { runFfmpeg: fakeFfmpeg }).pollVideoJobs()).toBe(0);
    expect(b.stats.polls).toBe(0);
    answer();
    expect(await a).toBe(1);
    expect((await latestRender(created.id)).status).toBe('rendering');

    // A worker that dies in the middle of a poll (its provider call never returns) keeps the
    // job only until its lease runs out; then another worker takes it and finishes it.
    let dyingStarted!: () => void;
    const dyingPolled = new Promise<void>((resolve) => (dyingStarted = resolve));
    const dying: VideoModel = {
      ...first.model,
      poll: () => {
        dyingStarted();
        return new Promise<never>(() => undefined);
      },
    };
    void renderer({ video: dying }, { runFfmpeg: fakeFfmpeg, leaseMs: 1000 }).pollVideoJobs();
    await dyingPolled;
    const c = stubVideo(budget, clip);
    const cRenderer = renderer({ video: c.model }, { runFfmpeg: fakeFfmpeg });
    expect(await cRenderer.pollVideoJobs()).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(await cRenderer.sweep()).toEqual({ polled: 1, rendered: 1 });
    expect(c.stats).toMatchObject({ polls: 1, settles: 1 });
    expect(await costRows(db)).toHaveLength(1);
    const set = await latestRender(created.id);
    expect(set).toMatchObject({ status: 'done', slots: [{ status: 'generated', kind: 'video' }] });
    const [job] = await db.selectFrom('render_video_jobs').selectAll().execute();
    expect(must(job)).toMatchObject({ status: 'done', media_id: must(set.slots[0]).mediaId });
  });

  it('renders again for a new version and on request; queued renders of older versions close', async () => {
    const { db, budget, renderer, post, latestRender } = await setup();
    const image = stubImage(budget);
    const created = await post(imageContent(generateSlot()));
    const v2 = await addVersion(db, {
      postId: created.id,
      content: imageContent(generateSlot('A pipe in a warm basement')),
      templateId: 'single-headline',
      createdBy: 'drafter',
      instruction: 'make it warmer',
    });
    const sets = must(await getPost(db, created.id)).renders;
    expect(sets.map((s) => [s.postVersionId, s.status])).toEqual([
      [v2.id, 'queued'],
      [must(created.versions[0]).id, 'failed'],
    ]);
    expect(must(sets[1]).reason).toBe('superseded by version 2');

    const r = renderer({ image: image.model });
    await r.sweep();
    expect(image.calls).toHaveLength(1);
    expect(await latestRender(created.id)).toMatchObject({ postVersionId: v2.id, status: 'done' });

    // Asking again adds a new set for the same version (the old one stays), once.
    const again = await r.queue(created.id, 'ana@example.com');
    expect(again).toMatchObject({
      status: 'queued',
      trigger: 'retry',
      requestedBy: 'ana@example.com',
    });
    expect((await r.queue(created.id, 'ana@example.com')).id).toBe(again.id);
    await r.sweep();
    const all = must(await getPost(db, created.id)).renders;
    expect(all.filter((s) => s.postVersionId === v2.id && s.status === 'done')).toHaveLength(2);
    // The redraft's media was generated again: two images, two costs for v2.
    expect(image.calls).toHaveLength(2);
    expect(must(must(await getPost(db, created.id)).versions[1]).renderCostUsd).toBeCloseTo(
      2 * IMAGE_USD,
    );
  });

  it('serves renders over HTTP with the safe file headers', async () => {
    const { db, budget, renderer, post, brandId, kit } = await setup();
    const r = renderer({ image: stubImage(budget).model });
    const runtime = {
      brand: { brand: { id: brandId, slug: 'acme', name: 'Acme Plumbing' }, kit },
      plan: async () => {
        throw new Error('not used');
      },
      collect: async () => [],
      nextWeekStart: () => '2026-01-12',
      draft: async () => {
        throw new Error('not used');
      },
      redraft: async () => {
        throw new Error('not used');
      },
      renderer: r,
    } as unknown as Runtime;
    const app = buildApp(createRepository(db, POLICY, runtime));
    const created = await post(imageContent(generateSlot()));
    await r.sweep();

    const list = await app.inject({ method: 'GET', url: `/posts/${created.id}/renders` });
    expect(list.statusCode).toBe(200);
    const body = list.json() as { renders: RenderSet[]; costByVersion: Record<string, number> };
    const fileId = must(must(body.renders[0]).files[0]).id;
    expect(body.costByVersion[must(created.versions[0]).id]).toBeCloseTo(IMAGE_USD);

    const detail = await app.inject({ method: 'GET', url: `/posts/${created.id}` });
    expect(detail.json()).toMatchObject({
      renders: [{ status: 'done', files: [{ id: fileId }] }],
      versions: [{ renderCostUsd: IMAGE_USD }],
    });

    const file = await app.inject({ method: 'GET', url: `/renders/${fileId}/file` });
    expect(file.statusCode).toBe(200);
    expect(file.headers).toMatchObject({
      'content-type': 'image/png',
      'x-content-type-options': 'nosniff',
      'content-disposition': `inline; filename="${fileId}.png"`,
      'content-security-policy': "default-src 'none'; img-src 'self'; media-src 'self'; sandbox",
      'cross-origin-resource-policy': 'same-origin',
      'accept-ranges': 'bytes',
    });
    expect(file.rawPayload.subarray(1, 4).toString()).toBe('PNG');
    const part = await app.inject({
      method: 'GET',
      url: `/renders/${fileId}/file`,
      headers: { range: 'bytes=0-7' },
    });
    expect(part.statusCode).toBe(206);
    expect(part.headers['content-range']).toMatch(/^bytes 0-7\/\d+$/);
    expect(part.rawPayload).toHaveLength(8);
    const bad = await app.inject({
      method: 'GET',
      url: `/renders/${fileId}/file`,
      headers: { range: 'bytes=999999999-' },
    });
    expect(bad.statusCode).toBe(416);
    const missing = await app.inject({ method: 'GET', url: `/renders/${randomUUID()}/file` });
    expect(missing.statusCode).toBe(404);

    const queued = await app.inject({
      method: 'POST',
      url: `/posts/${created.id}/render`,
      payload: { requestedBy: 'ana@example.com' },
    });
    expect(queued.statusCode).toBe(202);
    expect(queued.json()).toMatchObject({ render: { status: 'queued', trigger: 'retry' } });
    const noName = await app.inject({
      method: 'POST',
      url: `/posts/${created.id}/render`,
      payload: {},
    });
    expect(noName.statusCode).toBe(400);
  });

  it.skipIf(!ffmpeg)(
    'renders a real short video with a voice track (ffmpeg)',
    async () => {
      const { db, media, budget, renderer, post, latestRender, brandId } = await setup();
      const { item } = await media.upload(brandId, await png(540, 960, '#335577'), {
        uploadedBy: 'ana@example.com',
        alt: 'A boiler',
      });
      const voice = stubVoice(budget);
      const created = await post({
        text: 'Is your boiler louder than last winter?',
        media: [],
        script: [
          { say: 'Is your boiler louder than last winter?', onScreen: 'Noisy boiler?' },
          { say: 'Bleed the radiators first.', onScreen: null },
        ],
        mediaPlan: {
          templateId: 'short-video',
          slots: [
            {
              slot: 'beat-1',
              source: 'library',
              query: 'boiler',
              prompt: null,
              alt: 'A boiler',
              resolved: {
                mediaId: item.id,
                kind: 'image',
                source: 'own',
                score: 0.8,
                chosenBy: 'drafter',
              },
            },
          ],
        },
      });
      await renderer({ voice: voice.model }, { voiceId: 'narrator-1' }).sweep();
      const set = await latestRender(created.id);
      expect(set).toMatchObject({ status: 'done', voice: true, aiBadge: false });
      expect(voice.calls).toEqual([
        'Is your boiler louder than last winter? Bleed the radiators first.',
      ]);
      const file = must(set.files[0]);
      expect(file).toMatchObject({ kind: 'video', mime: 'video/mp4', width: 1080, height: 1920 });
      expect(file.durationSeconds).toBeGreaterThan(2);
      expect(await costRows(db)).toHaveLength(1);
      // A real 1080x1920 encode: seconds alone, longer under a full parallel suite, so the
      // default 5 s timeout made it flaky.
    },
    60_000,
  );
});

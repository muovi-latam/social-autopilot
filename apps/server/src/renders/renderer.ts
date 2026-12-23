import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import type { Kysely } from 'kysely';
import type {
  BrandKit,
  MediaPlan,
  Platform,
  PostContent,
  RenderCheck,
  RenderSet,
  RenderSlot,
  Template,
} from '@social-autopilot/core';
import { postContentSchema, renderCheckSchema, renderSlotSchema } from '@social-autopilot/core';
import type { ImageModel, SpeechModel, VideoJob, VideoModel } from '@social-autopilot/llm';
import { BudgetRefusedError, ContentPolicyError, isNoGeneration } from '@social-autopilot/llm';
import type { ClipInput, ImageInput, RenderReport, VideoBeat } from '@social-autopilot/render';
import { renderCarousel, renderImage, renderVideo, reportChecks } from '@social-autopilot/render';
import type { Database } from '../db/types.js';
import { withCostContext } from '../llm/budget.js';
import type { GeneratedInfo, MediaLibrary } from '../media/library.js';
import { UploadRejected } from '../media/process.js';
import type { MediaStore } from '../media/store.js';
import type { NewRenderFile, VideoJobOutcome } from '../store/index.js';
import {
  StoreError,
  claimRenderSet,
  failRenderSet,
  finishRenderSet,
  getPost,
  getRenderFile,
  insertVideoJob,
  notFound,
  queueRender,
  releaseRenderLease,
  releaseReservation,
  reservationSettled,
  saveRenderSlots,
  withPendingVideoJob,
} from '../store/index.js';
import type { Beat } from './content.js';
import {
  aspectRatio,
  clipSeconds,
  overlayText,
  rendererPlan,
  sameMissingPicture,
  slotKeys,
  videoBeats,
} from './content.js';
import { generationPrompt, identifiablePeopleReason } from './people.js';

/**
 * The render worker (issue #9): turns a queued render set into files.
 *
 * 1. Resolve the media slots of the version's plan, one by one, saving each result so a worker
 *    that dies never pays for the same picture twice: a `library` slot uses the item the
 *    version points to; a `generate` slot calls the brand's `image` step (or, in a video, the
 *    `video` step, falling back to an image when no video step is set up), through the budget
 *    (cost step `render`, recorded against the version), and saves the result to the library
 *    as `ai_generated` with its provider and model. A prompt that asks for real, identifiable
 *    people is refused in code (people.ts). `none`, a refusal (content policy, budget, the
 *    people rule) or an error leaves the slot unresolved with a check: never a silent blank.
 * 2. A video clip is a job: it is submitted, stored (render_video_jobs) and polled by later
 *    sweeps, so it survives a restart; the set waits, then is picked up again once every job
 *    has finished.
 * 3. Videos get a voice track from the `voice` step reading the script, when one is set up and
 *    RENDER_VOICE_ID names the voice; otherwise captions only.
 * 4. Draw with packages/render, store the files in the media store by content address, and
 *    mark the set done with its files and checks in one transaction.
 */

const IMAGE_DEADLINE_MS = 180_000;
const VIDEO_DEADLINE_MS = 20 * 60_000;
const VOICE_DEADLINE_MS = 120_000;
/** A worker holds a set this long; if it dies, another worker picks the set up after it. */
export const DEFAULT_RENDER_LEASE_MS = 15 * 60_000;
/** Who generated media is recorded as created by. */
export const RENDERER = 'renderer';

export interface RenderModels {
  image(): { model: ImageModel | null; problem: string | null };
  video(): { model: VideoModel | null; problem: string | null };
  voice(): { model: SpeechModel | null; problem: string | null };
}

export interface RendererDeps {
  db: Kysely<Database>;
  brand: { id: string };
  kit: BrandKit;
  models: RenderModels;
  media: Pick<MediaLibrary, 'read' | 'addGenerated'>;
  /** Where the rendered files are stored (the media store). */
  store: MediaStore;
  /** The voice the `voice` step reads with (RENDER_VOICE_ID); null for captions only. */
  voiceId: string | null;
  leaseMs?: number;
  log?: (message: string) => void;
  /** Replaces the ffmpeg call of video renders (tests). */
  runFfmpeg?: (args: readonly string[]) => Promise<void>;
}

export interface OpenedRender {
  body: Readable;
  contentType: string;
  size: number | null;
  range: { start: number; end: number } | null;
  filename: string;
}

export interface Renderer {
  /** Queues a render of the post's latest version (a person asked again). */
  queue(postId: string, requestedBy: string): Promise<RenderSet>;
  /** Claims and works on the next ready set; returns its id, or null when none is ready. */
  renderNext(): Promise<string | null>;
  /** Polls every pending video job once; returns how many were handled. */
  pollVideoJobs(max?: number): Promise<number>;
  /** The worker's tick: poll the video jobs, then render what is ready. */
  sweep(options?: { maxSets?: number }): Promise<{ polled: number; rendered: number }>;
  /** A rendered file, for `GET /renders/:id/file`. */
  open(fileId: string, range?: { start: number; end?: number }): Promise<OpenedRender | null>;
  /** The size of a rendered file, for range requests. */
  fileSize(fileId: string): Promise<number | null>;
}

const describe = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

const check = (
  code: RenderCheck['code'],
  where: string,
  message: string,
  severity: RenderCheck['severity'] = 'error',
): RenderCheck => ({ code, severity, where, message });

/** A refusal or a failure of a generation call, as a check. */
function generationCheck(where: string, error: unknown): RenderCheck {
  if (error instanceof BudgetRefusedError) {
    return check('generation_refused', where, `the budget refused it (${error.reason})`);
  }
  if (error instanceof ContentPolicyError) {
    return check(
      'generation_refused',
      where,
      "the provider's content policy refused the prompt; change it or pick a library photo",
    );
  }
  return check('generation_failed', where, `generation failed: ${describe(error)}`);
}

const unresolved = (base: RenderSlot, reason: string): RenderSlot => ({
  ...base,
  status: 'unresolved',
  mediaId: null,
  aiGenerated: false,
  reason,
});

const EXT = { 'image/png': 'png', 'video/mp4': 'mp4' } as const;

export function createRenderer(deps: RendererDeps): Renderer {
  const { db } = deps;
  const leaseMs = deps.leaseMs ?? DEFAULT_RENDER_LEASE_MS;
  const log = deps.log ?? (() => undefined);
  const brandId = deps.brand.id;

  const aiLabel = (format: Template['format']) => {
    const rules = deps.kit.rules.required_disclosures;
    const wanted = format === 'video' ? 'ai_video' : 'ai_image';
    return (rules.find((d) => d.when === wanted) ?? rules.find((d) => d.when === 'ai_image'))?.text;
  };

  async function storeOutput(bytes: Buffer, mime: 'image/png' | 'video/mp4') {
    const sha = createHash('sha256').update(bytes).digest('hex');
    const key = `${brandId}/renders/${sha}.${EXT[mime]}`;
    await deps.store.put(key, bytes, mime);
    return key;
  }

  async function saveGenerated(data: string, info: GeneratedInfo) {
    return deps.media.addGenerated(brandId, Buffer.from(data, 'base64'), info);
  }

  interface SlotContext {
    postId: string;
    versionId: string;
    renderSetId: string;
    format: Template['format'];
    size: { width: number; height: number };
    beats: Beat[];
    keys: Map<number, string>;
  }

  /** One slot of the plan: its picture, or why it has none. May submit a video job. */
  async function resolveSlot(
    index: number,
    plan: MediaPlan,
    ctx: SlotContext,
  ): Promise<{ slot: RenderSlot; check?: RenderCheck }> {
    const planned = plan.slots[index];
    if (!planned) throw new Error(`no slot ${index}`);
    const where = `${planned.slot} media`;
    const base: RenderSlot = {
      slot: planned.slot,
      slotIndex: index,
      status: 'none',
      kind: null,
      mediaId: null,
      aiGenerated: false,
      model: null,
      reason: null,
    };
    if (planned.source === 'none') return { slot: base };

    if (planned.resolved) {
      return {
        slot: {
          ...base,
          status: 'library',
          kind: planned.resolved.kind,
          mediaId: planned.resolved.mediaId,
          aiGenerated: planned.resolved.source === 'ai_generated',
        },
      };
    }
    if (planned.source === 'library') {
      const reason = `no library match for "${planned.query ?? ''}"`;
      return {
        slot: unresolved(base, reason),
        check: check(
          'media_unresolved',
          where,
          `${reason}: upload or pick a photo, then render again`,
        ),
      };
    }

    // `generate`.
    const prompt = planned.prompt?.trim() ?? '';
    const refusal = identifiablePeopleReason(prompt);
    if (refusal) {
      const reason = `not generated: ${refusal}. Generated media never shows real, identifiable people; use a photo from the library with recorded consent`;
      return { slot: unresolved(base, reason), check: check('generation_refused', where, reason) };
    }
    const cost = { postId: ctx.postId, postVersionId: ctx.versionId };
    const ratio = aspectRatio(ctx.size.width, ctx.size.height);

    if (ctx.format === 'video') {
      const { model } = deps.models.video();
      if (model && model.provider !== 'none') {
        const key = ctx.keys.get(index);
        const beat = key ? ctx.beats[Number(key.split('-')[1]) - 1] : undefined;
        try {
          const job = await withCostContext(cost, () =>
            model.submit({
              prompt: generationPrompt(prompt),
              durationSeconds: clipSeconds(beat),
              aspectRatio: ratio,
              deadlineMs: VIDEO_DEADLINE_MS,
            }),
          );
          if (!isNoGeneration(job)) {
            try {
              await insertVideoJob(db, { renderSetId: ctx.renderSetId, slotIndex: index, job });
            } catch (error) {
              await model.release(job).catch(() => undefined);
              throw error;
            }
            return {
              slot: {
                ...base,
                status: 'pending',
                kind: 'video',
                aiGenerated: true,
                model: `${job.provider}/${job.model}`,
              },
            };
          }
          // `none`: fall back to a generated still below.
        } catch (error) {
          const found = generationCheck(where, error);
          return { slot: unresolved(base, found.message), check: found };
        }
      }
    }

    const { model, problem } = deps.models.image();
    if (!model) {
      const reason = `no picture can be generated: ${problem ?? 'no image step'}`;
      return { slot: unresolved(base, reason), check: check('media_unresolved', where, reason) };
    }
    try {
      const result = await withCostContext(cost, () =>
        model.generate({
          prompt: generationPrompt(prompt),
          size: { aspectRatio: ratio },
          n: 1,
          deadlineMs: IMAGE_DEADLINE_MS,
        }),
      );
      if (isNoGeneration(result)) {
        const reason = `generation is off for the image step (${result.reason}); pick a library photo`;
        return { slot: unresolved(base, reason), check: check('media_unresolved', where, reason) };
      }
      const image = result.images[0];
      if (!image) throw new Error('the provider returned no image');
      const item = await saveGenerated(image.data, {
        provider: result.label.provider,
        model: result.label.model,
        alt: planned.alt,
        prompt,
        createdBy: RENDERER,
      });
      return {
        slot: {
          ...base,
          status: 'generated',
          kind: item.kind,
          mediaId: item.id,
          aiGenerated: true,
          model: `${result.label.provider}/${result.label.model}`,
        },
      };
    } catch (error) {
      const found =
        error instanceof UploadRejected
          ? check(
              'generation_failed',
              where,
              `the generated picture could not be used: ${error.message}`,
            )
          : generationCheck(where, error);
      return { slot: unresolved(base, found.message), check: found };
    }
  }

  interface Loaded {
    postId: string;
    versionId: string;
    platform: Platform;
    content: PostContent;
    plan: MediaPlan;
    template: Template;
    size: { width: number; height: number };
  }

  async function load(row: { id: string; post_id: string; post_version_id: string }) {
    const post = await db
      .selectFrom('posts')
      .select(['id', 'platform', 'brand_id'])
      .where('id', '=', row.post_id)
      .executeTakeFirst();
    const version = await db
      .selectFrom('post_versions')
      .select(['id', 'content'])
      .where('id', '=', row.post_version_id)
      .executeTakeFirst();
    if (!post || !version) return 'the post or its version no longer exists';
    const content = postContentSchema.parse(version.content);
    const plan = content.mediaPlan;
    if (!plan?.templateId) return 'the version has no template';
    const template = deps.kit.templates.find((t) => t.id === plan.templateId);
    if (!template) return `template "${plan.templateId}" is not in the brand kit`;
    const size = template.sizes[post.platform];
    if (!size) return `template "${template.id}" has no size for ${post.platform}`;
    const loaded: Loaded = {
      postId: post.id,
      versionId: version.id,
      platform: post.platform,
      content,
      plan,
      template,
      size,
    };
    return loaded;
  }

  async function render(
    setId: string,
    loaded: Loaded,
    slotsIn: RenderSlot[],
    checksIn: RenderCheck[],
    keys: Map<number, string>,
    beats: Beat[],
  ) {
    const { template, content, plan, platform } = loaded;
    const slots = slotsIn.map((s) => ({ ...s }));
    const checks = [...checksIn];
    const pictures = new Map<number, { data: Buffer; kind: 'image' | 'video'; ai: boolean }>();
    for (const [i, slot] of slots.entries()) {
      if (!slot.mediaId || (slot.status !== 'library' && slot.status !== 'generated')) continue;
      const read = await deps.media.read(slot.mediaId);
      const where = `${slot.slot} media`;
      if (!read) {
        const reason = 'the library item can no longer be used (deleted, or consent withdrawn)';
        slots[i] = unresolved(slot, reason);
        checks.push(check('media_unresolved', where, reason));
        continue;
      }
      if (template.format !== 'video' && read.item.kind !== 'image') {
        const reason = 'a video clip cannot go in an image or carousel template';
        slots[i] = unresolved(slot, reason);
        checks.push(check('media_unresolved', where, reason));
        continue;
      }
      pictures.set(slot.slotIndex, {
        data: read.bytes,
        kind: read.item.kind,
        ai: read.item.source === 'ai_generated',
      });
    }
    const brand = { aiLabel: aiLabel(template.format) ?? '' };
    const mediaPlan = rendererPlan(plan, slots, keys);
    const byKey = new Map([...keys].map(([index, key]) => [key, pictures.get(index)]));
    const images: Record<string, ImageInput> = {};
    for (const [key, picture] of byKey) {
      if (picture?.kind === 'image') images[key] = { data: picture.data, aiGenerated: picture.ai };
    }

    const files: NewRenderFile[] = [];
    let report: RenderReport;
    let voice = false;
    if (template.format === 'image') {
      const out = await renderImage({
        template,
        brand,
        platform,
        content: { slots: overlayText(content, template), mediaPlan },
        images,
      });
      const bytes = Buffer.from(out.png);
      files.push({
        kind: 'image',
        index: 0,
        storageKey: await storeOutput(bytes, 'image/png'),
        mime: 'image/png',
        width: out.width,
        height: out.height,
        durationSeconds: null,
        sizeBytes: bytes.length,
        report: out.report,
      });
      report = out.report;
    } else if (template.format === 'carousel') {
      const slides = content.slides ?? [];
      if (slides.length === 0) throw new StoreError('invalid', 'the version has no slides');
      const out = await renderCarousel({ template, brand, platform, slides, mediaPlan, images });
      for (const [index, slide] of out.slides.entries()) {
        const bytes = Buffer.from(slide.png);
        files.push({
          kind: 'image',
          index,
          storageKey: await storeOutput(bytes, 'image/png'),
          mime: 'image/png',
          width: slide.width,
          height: slide.height,
          durationSeconds: null,
          sizeBytes: bytes.length,
          report: slide.report,
        });
      }
      report = out.report;
    } else {
      if (beats.length === 0) throw new StoreError('invalid', 'the version has no script or text');
      const clips: ClipInput[] = [];
      const videoBeatsIn: VideoBeat[] = beats.map((beat, i) => {
        const picture = byKey.get(`beat-${i + 1}`);
        const out: VideoBeat = { text: beat.text };
        if (beat.onScreen) out.onScreen = beat.onScreen;
        if (picture?.kind === 'video') {
          clips.push({ data: picture.data, aiGenerated: picture.ai });
          out.clip = clips.length - 1;
        } else if (picture) {
          out.image = { data: picture.data, aiGenerated: picture.ai };
        }
        return out;
      });
      const voiced = await voiceTrack(loaded, beats, checks);
      voice = voiced !== null;
      const dir = await mkdtemp(join(tmpdir(), 'social-autopilot-video-'));
      try {
        const out = await renderVideo({
          template,
          brand,
          platform,
          beats: videoBeatsIn,
          clips,
          mediaPlan,
          outFile: join(dir, 'video.mp4'),
          ...(voiced ? { voice: voiced } : {}),
          ...(deps.runFfmpeg ? { runFfmpeg: deps.runFfmpeg } : {}),
        });
        const bytes = await readFile(out.path);
        files.push({
          kind: 'video',
          index: 0,
          storageKey: await storeOutput(bytes, 'video/mp4'),
          mime: 'video/mp4',
          width: out.width,
          height: out.height,
          durationSeconds: out.duration,
          sizeBytes: bytes.length,
          report: out.report,
        });
        report = out.report;
        if (out.report.overDuration) {
          checks.push(
            check(
              'over_duration',
              'video',
              `${out.duration} s is longer than the template's ${template.max_duration_seconds} s`,
              'warning',
            ),
          );
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    // A slot left unresolved already has its check (why it has no picture); the renderer's own
    // "picture missing" for the same picture would say it twice. Any other missing picture (a
    // required one the plan has no slot for, an unreadable file) is still reported.
    const unresolvedKeys = slots
      .filter((s) => s.status === 'unresolved')
      .flatMap((s) => {
        const key = keys.get(s.slotIndex);
        return key ? [key] : [];
      });
    const reported: RenderReport = {
      ...report,
      missingImages: report.missingImages.filter(
        (m) =>
          m.reason !== 'not provided' ||
          !unresolvedKeys.some((key) => sameMissingPicture(m.slot, key, template)),
      ),
    };
    for (const found of reportChecks(reported)) checks.push(renderCheckSchema.parse(found));
    await finishRenderSet(db, setId, {
      files,
      slots,
      checks,
      aiBadge: report.aiBadge,
      voice,
    });
  }

  /** The voice track of a video, or null for captions only (with a check when it failed). */
  async function voiceTrack(
    loaded: Loaded,
    beats: Beat[],
    checks: RenderCheck[],
  ): Promise<Uint8Array | null> {
    const { model } = deps.models.voice();
    if (!model || model.provider === 'none') return null;
    if (!deps.voiceId) {
      checks.push(
        check(
          'voice_skipped',
          'voice',
          'a voice step is configured but RENDER_VOICE_ID is not set: captions only',
          'warning',
        ),
      );
      return null;
    }
    try {
      const result = await withCostContext(
        { postId: loaded.postId, postVersionId: loaded.versionId },
        () =>
          model.generate({
            text: beats.map((b) => b.text).join(' '),
            voice: deps.voiceId ?? '',
            deadlineMs: VOICE_DEADLINE_MS,
          }),
      );
      if (isNoGeneration(result)) return null;
      return Buffer.from(result.audio.data, 'base64');
    } catch (error) {
      const found = generationCheck('voice', error);
      checks.push({
        ...found,
        code: 'voice_skipped',
        severity: 'warning',
        message: `captions only: ${found.message}`,
      });
      return null;
    }
  }

  async function work(row: {
    id: string;
    post_id: string;
    post_version_id: string;
    slots: unknown;
    checks: unknown;
  }) {
    const loaded = await load(row);
    if (typeof loaded === 'string') {
      await failRenderSet(db, row.id, loaded);
      return;
    }
    const { plan, template, content } = loaded;
    const beats = template.format === 'video' ? videoBeats(content, template) : [];
    const count =
      template.format === 'carousel'
        ? (content.slides?.length ?? 0)
        : template.format === 'video'
          ? beats.length
          : 1;
    const keys = slotKeys(plan, template.format, count);
    const slots = renderSlotSchema.array().parse(row.slots ?? []);
    const checks = renderCheckSchema.array().parse(row.checks ?? []);
    const ctx: SlotContext = {
      postId: loaded.postId,
      versionId: loaded.versionId,
      renderSetId: row.id,
      format: template.format,
      size: loaded.size,
      beats,
      keys,
    };
    // Resolve the slots not resolved yet, saving after each one.
    for (let index = slots.length; index < plan.slots.length; index++) {
      const { slot, check: found } = await resolveSlot(index, plan, ctx);
      slots.push(slot);
      if (found) checks.push(found);
      await saveRenderSlots(db, row.id, slots, checks);
    }
    if (slots.some((s) => s.status === 'pending')) {
      // Wait for the video jobs; a later sweep polls them and then picks the set up again.
      await releaseRenderLease(db, row.id);
      log(`render ${row.id}: waiting for video generation`);
      return;
    }
    try {
      await render(row.id, loaded, slots, checks, keys, beats);
      log(`render ${row.id}: done`);
    } catch (error) {
      await failRenderSet(db, row.id, describe(error), { slots, checks });
      log(`render ${row.id}: failed, ${describe(error)}`);
    }
  }

  async function pollOne(seen: readonly string[]): Promise<string | null> {
    return withPendingVideoJob(
      db,
      brandId,
      leaseMs,
      async (pending): Promise<VideoJobOutcome> => {
        const job = pending.job as VideoJob;
        const set = await db
          .selectFrom('render_sets')
          .select(['slots'])
          .where('id', '=', pending.renderSetId)
          .executeTakeFirst();
        const base =
          renderSlotSchema
            .array()
            .parse(set?.slots ?? [])
            .find((s) => s.slotIndex === pending.slotIndex) ??
          renderSlotSchema.parse({
            slot: `slot ${pending.slotIndex}`,
            slotIndex: pending.slotIndex,
            status: 'pending',
            kind: 'video',
            mediaId: null,
            aiGenerated: true,
          });
        const where = `${base.slot} media`;
        const failed = (found: RenderCheck, error: string): VideoJobOutcome => ({
          status: 'failed',
          error,
          slot: unresolved(base, found.message),
          check: found,
        });

        const { model } = deps.models.video();
        if (!model || model.provider !== job.provider || model.model !== job.model) {
          // The step changed since the job was submitted: nothing can poll it any more.
          if (!(await reservationSettled(db, job.reservation.reservationId))) {
            await releaseReservation(db, job.reservation.reservationId).catch(() => undefined);
          }
          const reason = `the video step is no longer ${job.provider}/${job.model}; the job was abandoned`;
          return failed(check('generation_failed', where, reason), reason);
        }
        let result;
        try {
          result = await model.poll(job);
        } catch (error) {
          const found = generationCheck(where, error);
          return failed(found, describe(error));
        }
        if (result.status === 'pending') return { status: 'pending' };
        if (result.status === 'failed') {
          const found = generationCheck(where, result.error);
          return failed(found, describe(result.error));
        }
        const video = result.video.videos[0];
        if (!video) {
          const found = check('generation_failed', where, 'the job finished without a video');
          return failed(found, found.message);
        }
        let item;
        try {
          // Errors other than an unusable file propagate: nothing is written, the job stays
          // pending, and the next sweep polls it again (its cost is settled only once).
          item = await saveGenerated(video.data, {
            provider: result.video.label.provider,
            model: result.video.label.model,
            alt: null,
            prompt: (await promptOf(pending.renderSetId, pending.slotIndex)) ?? 'generated clip',
            createdBy: RENDERER,
          });
        } catch (error) {
          if (!(error instanceof UploadRejected)) throw error;
          const found = check(
            'generation_failed',
            where,
            `the generated clip could not be used: ${error.message}`,
          );
          return failed(found, found.message);
        }
        return {
          status: 'done',
          mediaId: item.id,
          slot: {
            ...base,
            status: 'generated',
            kind: item.kind,
            mediaId: item.id,
            aiGenerated: true,
            model: `${job.provider}/${job.model}`,
          },
        };
      },
      seen,
    );
  }

  async function promptOf(setId: string, slotIndex: number): Promise<string | null> {
    const row = await db
      .selectFrom('render_sets')
      .innerJoin('post_versions', 'post_versions.id', 'render_sets.post_version_id')
      .select('post_versions.content')
      .where('render_sets.id', '=', setId)
      .executeTakeFirst();
    if (!row) return null;
    const content = postContentSchema.safeParse(row.content);
    return content.success ? (content.data.mediaPlan?.slots[slotIndex]?.prompt ?? null) : null;
  }

  const renderer: Renderer = {
    async queue(postId, requestedBy) {
      const post = await getPost(db, postId);
      if (!post || post.brandId !== brandId) throw notFound('post', postId);
      return queueRender(db, { postId, requestedBy });
    },
    async renderNext() {
      const row = await claimRenderSet(db, brandId, leaseMs);
      if (!row) return null;
      try {
        await work(row);
      } catch (error) {
        await failRenderSet(db, row.id, describe(error));
        log(`render ${row.id}: failed, ${describe(error)}`);
      }
      return row.id;
    },
    async pollVideoJobs(max = 20) {
      const seen: string[] = [];
      while (seen.length < max) {
        try {
          const id = await pollOne(seen);
          if (!id) break;
          seen.push(id);
        } catch (error) {
          log(`video job: will retry, ${describe(error)}`);
          break;
        }
      }
      return seen.length;
    },
    async sweep(options = {}) {
      const polled = await renderer.pollVideoJobs();
      let rendered = 0;
      const max = options.maxSets ?? 10;
      while (rendered < max && (await renderer.renderNext())) rendered++;
      return { polled, rendered };
    },
    async fileSize(fileId) {
      const found = await getRenderFile(db, fileId);
      return found ? found.file.sizeBytes : null;
    },
    async open(fileId, range) {
      const found = await getRenderFile(db, fileId);
      if (!found) return null;
      const stored = await deps.store.get(found.storageKey, range);
      if (!stored) return null;
      return {
        body: stored.body,
        contentType: found.file.mime,
        size: stored.size,
        range: stored.range ?? null,
        filename: `${found.file.id}.${EXT[found.file.mime]}`,
      };
    },
  };
  return renderer;
}

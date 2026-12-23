import { describe, expect, it } from 'vitest';
import {
  canGenerate,
  slotSources,
  toContent,
  writePostSchema,
  writePostTool,
} from '../writePost.js';

const video = {
  platform: 'tiktok' as const,
  format: 'video' as const,
  templateIds: ['short-video'],
  generation: { image: true, video: true },
};

describe('write_post: the words on the picture and the video script', () => {
  it('offers overlay and script for a video, and neither on a carousel', () => {
    const props = writePostTool(video).inputSchema.properties as Record<string, unknown>;
    expect(props).toHaveProperty('overlay');
    expect(props).toHaveProperty('script');
    const carousel = writePostTool({ ...video, format: 'carousel', templateIds: ['tips-carousel'] })
      .inputSchema.properties as Record<string, unknown>;
    expect(carousel).not.toHaveProperty('overlay');
    expect(carousel).not.toHaveProperty('script');
  });

  it('keeps the overlay and the script in the content', () => {
    const output = writePostSchema(video).parse({
      text: 'Frozen pipes? Wrap them tonight.',
      hashtags: ['winterprep'],
      overlay: { hook: 'Frozen pipes?', caption_line: ' ' },
      script: [
        { say: 'Frozen pipes burst at night.', on_screen: 'Frozen pipes?' },
        { say: 'Wrap them before you sleep.', on_screen: '' },
      ],
      media_plan: { template_id: 'short-video', slots: [] },
    });
    const content = toContent(output, video);
    expect(content.overlay).toEqual({ hook: 'Frozen pipes?' });
    expect(content.script).toEqual([
      { say: 'Frozen pipes burst at night.', onScreen: 'Frozen pipes?' },
      { say: 'Wrap them before you sleep.', onScreen: null },
    ]);
  });
});

/** The write_post tool's JSON schema, down to a slot's properties. */
type ToolSchema = {
  properties: {
    media_plan: {
      properties: { slots: { items: { properties: Record<string, { enum?: string[] }> } } };
    };
  };
};

describe('write_post: what the media steps can make', () => {
  const carousel = {
    platform: 'instagram' as const,
    format: 'carousel' as const,
    templateIds: ['tips-carousel'],
  };
  const OFF = { image: false, video: false };
  const ON = { image: true, video: true };
  const slots = (tool: ReturnType<typeof writePostTool>) =>
    (tool.inputSchema as unknown as ToolSchema).properties.media_plan.properties.slots.items
      .properties;
  const output = (source: string) => ({
    text: 'Frozen hose bibs split overnight.',
    hashtags: [],
    slides: [
      { headline: 'Disconnect the hose', body: '' },
      { headline: 'Drain the tap', body: '' },
    ],
    media_plan: {
      template_id: 'tips-carousel',
      slots: [
        source === 'generate'
          ? { slot: 'slide-1', source, prompt: 'A frozen tap', alt: 'A frozen tap' }
          : { slot: 'slide-1', source, query: 'pipe', alt: 'A pipe' },
      ],
    },
  });

  it('offers and accepts generate only when the step for the format is on', () => {
    expect(slots(writePostTool({ ...carousel, generation: ON })).source?.enum).toEqual([
      'library',
      'generate',
      'none',
    ]);
    const off = slots(writePostTool({ ...carousel, generation: OFF }));
    expect(off.source?.enum).toEqual(['library', 'none']);
    expect(off).not.toHaveProperty('prompt');

    expect(
      writePostSchema({ ...carousel, generation: ON }).safeParse(output('generate')).success,
    ).toBe(true);
    const refused = writePostSchema({ ...carousel, generation: OFF }).safeParse(output('generate'));
    expect(refused.success).toBe(false);
    expect(refused.error?.issues[0]).toMatchObject({
      path: ['media_plan', 'slots', 0, 'source'],
      message: expect.stringMatching(/must be one of: library, none/),
    });
    expect(
      writePostSchema({ ...carousel, generation: OFF }).safeParse(output('library')).success,
    ).toBe(true);
  });

  it('lets a video generate with either step (a still stands in for a clip)', () => {
    const video = { platform: 'tiktok' as const, format: 'video' as const, templateIds: [] };
    expect(canGenerate('video', { image: true, video: false })).toBe(true);
    expect(canGenerate('video', { image: false, video: true })).toBe(true);
    expect(canGenerate('image', { image: false, video: true })).toBe(false);
    expect(slotSources({ ...video, generation: OFF })).toEqual(['library', 'none']);
  });

  it('keeps no slot in a text-only plan: no template, nothing is rendered', () => {
    const facebook = {
      platform: 'facebook' as const,
      format: 'carousel' as const,
      templateIds: [],
      generation: ON,
    };
    const parsed = writePostSchema(facebook).parse({
      ...output('generate'),
      media_plan: { template_id: null, slots: output('generate').media_plan.slots },
    });
    expect(toContent(parsed, facebook).mediaPlan).toEqual({ templateId: null, slots: [] });
  });
});

import { describe, expect, it } from 'vitest';
import { toContent, writePostSchema, writePostTool } from '../writePost.js';

const video = {
  platform: 'tiktok' as const,
  format: 'video' as const,
  templateIds: ['short-video'],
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

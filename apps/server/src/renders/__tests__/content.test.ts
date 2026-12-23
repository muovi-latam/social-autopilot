import { describe, expect, it } from 'vitest';
import type { MediaPlan, PostContent, Template } from '@social-autopilot/core';
import { loadExampleKit } from '../../planner/__tests__/fixtures.js';
import { aspectRatio, overlayText, sameMissingPicture, slotKeys, videoBeats } from '../content.js';
import { generationPrompt, identifiablePeopleReason } from '../people.js';

const kit = await loadExampleKit();
const template = (id: string): Template => {
  const found = kit.templates.find((t) => t.id === id);
  if (!found) throw new Error(`no template ${id}`);
  return found;
};

const content = (over: Partial<PostContent> = {}): PostContent => ({
  text: 'Pipes by outside walls freeze first. Wrap them tonight.\n\n#winterprep #plumbing',
  media: [],
  ...over,
});

describe('the people rule', () => {
  it.each([
    'A portrait of a smiling plumber',
    'Our team standing in front of the van',
    'A photo of Jane Doe fixing a sink',
    'A celebrity holding a wrench',
    'Close-up of the face of a customer',
    'Someone who looks like a famous actor',
  ])('refuses "%s"', (prompt) => {
    expect(identifiablePeopleReason(prompt)).not.toBeNull();
  });

  it.each([
    'A pipe wrapped in grey foam insulation by a brick wall',
    'Hands in work gloves tightening a valve, no face visible',
    'Steam rising from a boiler pipe in a basement',
  ])('allows "%s"', (prompt) => {
    expect(identifiablePeopleReason(prompt)).toBeNull();
  });

  it('sends every prompt with the anonymity instruction', () => {
    expect(generationPrompt(' A frozen pipe ')).toMatch(
      /^A frozen pipe\n\nDo not depict any real or identifiable person/,
    );
  });
});

describe('what the renderer draws', () => {
  it('uses the overlay for template text, or the first sentence of an older version', () => {
    const t = template('single-headline');
    expect(
      overlayText(content({ overlay: { headline: 'Wrap your pipes', nope: 'x' } }), t),
    ).toEqual({ headline: 'Wrap your pipes' });
    expect(overlayText(content(), t)).toEqual({ headline: 'Pipes by outside walls freeze first.' });
  });

  it('takes the script as beats, or one beat per sentence, with the hook as the first card', () => {
    const t = template('short-video');
    expect(
      videoBeats(
        content({
          overlay: { hook: 'Frozen pipes?' },
          script: [
            { say: 'Pipes freeze first by outside walls.', onScreen: null },
            { say: 'Wrap them tonight.', onScreen: 'Wrap them' },
          ],
        }),
        t,
      ),
    ).toEqual([
      { text: 'Pipes freeze first by outside walls.', onScreen: 'Frozen pipes?' },
      { text: 'Wrap them tonight.', onScreen: 'Wrap them' },
    ]);
    expect(videoBeats(content(), t)).toEqual([
      { text: 'Pipes by outside walls freeze first.' },
      { text: 'Wrap them tonight.' },
    ]);
  });

  it('maps plan slots to the renderer keys', () => {
    const slot = (name: string, source: 'library' | 'generate' | 'none' = 'library') => ({
      slot: name,
      source,
      query: null,
      prompt: null,
      alt: null,
    });
    const plan = (...slots: ReturnType<typeof slot>[]): MediaPlan => ({ templateId: 't', slots });
    expect([
      ...slotKeys(plan(slot('cover'), slot('photo'), slot('slide-3')), 'carousel', 4),
    ]).toEqual([
      [0, 'slide-1'],
      [2, 'slide-3'],
      [1, 'slide-2'],
    ]);
    expect([...slotKeys(plan(slot('shot-2'), slot('x'), slot('y', 'none')), 'video', 2)]).toEqual([
      [0, 'beat-2'],
      [1, 'beat-1'],
    ]);
    expect([...slotKeys(plan(slot('hero')), 'image', 1)]).toEqual([[0, 'hero']]);
  });

  it('asks providers for the nearest common aspect ratio', () => {
    expect(aspectRatio(1080, 1350)).toBe('4:5');
    expect(aspectRatio(1080, 1920)).toBe('9:16');
    expect(aspectRatio(1600, 900)).toBe('16:9');
    expect(aspectRatio(1200, 1200)).toBe('1:1');
    expect(aspectRatio(1080, 1349)).toBe('4:5');
  });
});

describe('one missing picture, one flag', () => {
  const region = { x: 0, y: 0, w: 100, h: 100 };
  const pictures = (...ids: string[]) => ({
    text: {},
    images: ids.map((id) => ({
      id,
      region,
      bleed: false,
      fit: 'cover' as const,
      required: false,
      overlay: 0,
    })),
    safe_areas: {},
  });

  it('matches the renderer label of the slot it already flagged, and nothing else', () => {
    const carousel = template('tips-carousel');
    expect(sameMissingPicture('slide-1', 'slide-1', carousel)).toBe(true);
    expect(sameMissingPicture('slide-10', 'slide-1', carousel)).toBe(false);
    expect(sameMissingPicture('slide-2', 'slide-1', carousel)).toBe(false);

    const video = template('short-video');
    expect(sameMissingPicture('beat 2 image', 'beat-2', video)).toBe(true);
    expect(sameMissingPicture('beat 3 image', 'beat-2', video)).toBe(false);

    // An image template with one picture: any slot name means that picture.
    const image = template('single-headline');
    expect(sameMissingPicture('image', 'image', image)).toBe(true);
    expect(sameMissingPicture('image', 'hero', image)).toBe(true);
  });

  it('keeps a missing picture the plan has no slot for (a second, required picture)', () => {
    const twoPictures = { ...template('single-headline'), layout: pictures('photo', 'badge') };
    expect(sameMissingPicture('photo', 'photo', twoPictures)).toBe(true);
    expect(sameMissingPicture('badge', 'photo', twoPictures)).toBe(false);
    const twoPerSlide = { ...template('tips-carousel'), layout: pictures('photo', 'badge') };
    expect(sameMissingPicture('slide-1-photo', 'slide-1', twoPerSlide)).toBe(true);
    expect(sameMissingPicture('slide-1-badge', 'slide-1', twoPerSlide)).toBe(false);
  });
});

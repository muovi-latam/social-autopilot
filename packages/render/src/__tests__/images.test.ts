import { describe, expect, it } from 'vitest';
import { placeImage, renderCarousel, renderImage, reportChecks } from '../index.js';
import { assertSelfContainedSvg, imageInfo } from '../images.js';
import { exampleTemplate, LOGO, pixelAt, testPng } from './helpers.js';

describe('focal-point crop', () => {
  const box = { w: 1000, h: 1000 };

  it('cover fills the box and centres the focal point when the edges allow', () => {
    const p = placeImage(box, { width: 2000, height: 1000 }, 'cover', { x: 0.6, y: 0.5 });
    expect(p.scale).toBe(1);
    expect(p.width).toBe(2000);
    // Focal x at 1200 px of the picture lands on the box centre (500): left = -700.
    expect(p.left).toBe(-700);
    expect(p.top).toBe(0);
  });

  it('cover never shows past the picture edge', () => {
    const right = placeImage(box, { width: 2000, height: 1000 }, 'cover', { x: 1, y: 0.5 });
    expect(right.left).toBe(-1000);
    const left = placeImage(box, { width: 2000, height: 1000 }, 'cover', { x: 0, y: 0.5 });
    expect(left.left).toBe(0);
  });

  it('contain shows the whole picture, centred', () => {
    const p = placeImage(box, { width: 2000, height: 1000 }, 'contain');
    expect(p).toEqual({ left: 0, top: 250, width: 1000, height: 500, scale: 0.5 });
  });

  it('reads PNG and JPEG sizes', () => {
    expect(imageInfo(testPng(30, 20))).toEqual({ mime: 'image/png', width: 30, height: 20 });
    // SOI, APP0 (length 4), SOF0 with height 20 and width 30.
    const jpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x14,
      0x00, 0x1e, 0x03, 0x00, 0x00, 0x00, 0x00,
    ]);
    expect(imageInfo(jpeg)).toEqual({ mime: 'image/jpeg', width: 30, height: 20 });
    expect(imageInfo(new TextEncoder().encode('GIF89a...'))).toBeNull();
  });
});

describe('image slots in a render', () => {
  it('reports a small picture enlarged beyond 1.5x', async () => {
    const template = await exampleTemplate('single-headline');
    const out = await renderImage({
      template,
      brand: {},
      platform: 'instagram',
      content: { slots: { headline: 'Tiny photo' } },
      images: { image: { data: testPng(400, 500) } },
    });
    expect(out.report.upscaled).toEqual([{ slot: 'image', factor: 2.7 }]);
    expect(reportChecks(out.report)).toContainEqual(
      expect.objectContaining({ code: 'image_upscaled', severity: 'warning' }),
    );
  });

  it('reports a picture the media plan expects but nobody supplied, and one it cannot read', async () => {
    const template = await exampleTemplate('single-headline');
    const out = await renderImage({
      template,
      brand: {},
      platform: 'instagram',
      content: {
        slots: { headline: 'Where is the photo?' },
        mediaPlan: {
          templateId: 'single-headline',
          slots: [{ slot: 'image', source: 'library', query: 'van', prompt: null, alt: 'Our van' }],
        },
      },
    });
    expect(out.report.missingImages).toEqual([{ slot: 'image', reason: 'not provided' }]);

    const gif = await renderImage({
      template,
      brand: {},
      platform: 'instagram',
      content: { slots: { headline: 'GIF' } },
      images: { image: { data: new TextEncoder().encode('GIF89a......') } },
    });
    expect(gif.report.missingImages).toEqual([{ slot: 'image', reason: 'unsupported format' }]);
  });

  it('refuses an SVG logo that points outside itself', () => {
    const enc = new TextEncoder();
    expect(() => assertSelfContainedSvg(LOGO)).not.toThrow();
    expect(() =>
      assertSelfContainedSvg(enc.encode('<svg><image href="file:///etc/passwd"/></svg>')),
    ).toThrow(/outside itself/);
    expect(() =>
      assertSelfContainedSvg(enc.encode('<svg><rect style="fill:url(https://x.test/a)"/></svg>')),
    ).toThrow(/outside itself/);
    expect(() => assertSelfContainedSvg(enc.encode('<svg><script>1</script></svg>'))).toThrow();
  });
});

describe('AI badge', () => {
  const generatedPlan = {
    templateId: 'single-headline',
    slots: [
      {
        slot: 'image',
        source: 'generate' as const,
        query: null,
        prompt: 'a tidy boiler room',
        alt: 'Boiler',
      },
    ],
  };

  it('is drawn when the media plan says the picture is generated', async () => {
    const template = await exampleTemplate('single-headline');
    const photo = testPng(1080, 1350, '#FFFFFF', '#FFFFFF');
    const plain = await renderImage({
      template,
      brand: {},
      platform: 'instagram',
      content: { slots: { headline: 'Boiler care' } },
      images: { image: { data: photo } },
    });
    const ai = await renderImage({
      template,
      brand: { aiLabel: 'Image generated with AI' },
      platform: 'instagram',
      content: { slots: { headline: 'Boiler care' }, mediaPlan: generatedPlan },
      images: { image: { data: photo } },
    });
    expect(plain.report.aiBadge).toBe(false);
    expect(ai.report.aiBadge).toBe(true);
    // The badge sits in the top-right corner of the safe area (the logo is bottom-right):
    // sample its right-hand padding, halfway down the pill.
    const x = Math.floor(1080 * 0.94) - 8;
    const y = Math.round(1350 * 0.05) + 25;
    const [r0] = pixelAt(plain.png, 1080, 1350, x, y);
    const [r1] = pixelAt(ai.png, 1080, 1350, x, y);
    expect(r1).toBeLessThan((r0 ?? 0) - 40);
  });

  it('is drawn when the picture itself is flagged as generated', async () => {
    const template = await exampleTemplate('single-headline');
    const out = await renderImage({
      template,
      brand: {},
      platform: 'instagram',
      content: { slots: { headline: 'Flagged' } },
      images: { image: { data: testPng(1080, 1350), aiGenerated: true } },
    });
    expect(out.report.aiBadge).toBe(true);
  });

  it('is drawn only on the carousel slides whose picture is generated', async () => {
    const template = await exampleTemplate('tips-carousel');
    const out = await renderCarousel({
      template,
      brand: {},
      platform: 'instagram',
      slides: [
        { headline: 'Cover', body: '' },
        { headline: 'Real photo', body: '' },
        { headline: 'Generated', body: '' },
      ],
      images: {
        'slide-2': { data: testPng(1080, 1350) },
        'slide-3': { data: testPng(1080, 1350) },
      },
      mediaPlan: {
        templateId: 'tips-carousel',
        slots: [
          { slot: 'slide-2', source: 'library', query: 'van', prompt: null, alt: 'Van' },
          { slot: 'slide-3', source: 'generate', query: null, prompt: 'pipes', alt: 'Pipes' },
        ],
      },
    });
    expect(out.slides.map((s) => s.report.aiBadge)).toEqual([false, false, true]);
    expect(out.report.aiBadge).toBe(true);
  });
});

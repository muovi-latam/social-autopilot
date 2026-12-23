import { describe, expect, it } from 'vitest';
import { renderCarousel, renderImage } from '../index.js';
import { exampleTemplate, LOGO, sha, testPng } from './helpers.js';

/**
 * Byte-level snapshots. Satori's SVG is pure JavaScript and resvg rasterises without system
 * fonts, so the PNG bytes are the same on macOS arm64 and Linux x64/arm64 (checked when the
 * engine was chosen, docs/design.md). A change of fonts, Satori or resvg changes the hashes:
 * look at the new PNGs, then update with `npx vitest run -u`.
 */
describe('example templates, fictional Acme Plumbing content', () => {
  const brand = { logo: LOGO };

  it('single-headline on every platform it declares', async () => {
    const template = await exampleTemplate('single-headline');
    const hashes: Record<string, { svg: string; png: string }> = {};
    for (const platform of ['instagram', 'facebook', 'linkedin', 'x'] as const) {
      const out = await renderImage({
        template,
        brand,
        platform,
        content: {
          slots: {
            headline: 'Three signs your water heater needs a check-up',
            subhead: 'Rusty water, rumbling noises or a puddle under the tank: call before winter.',
          },
        },
      });
      expect(out.report.overflow).toEqual([]);
      hashes[platform] = { svg: sha(out.svg), png: sha(out.png) };
    }
    expect(hashes).toMatchSnapshot();
  });

  it('single-headline with a photo and its focal point', async () => {
    const template = await exampleTemplate('single-headline');
    const out = await renderImage({
      template,
      brand,
      platform: 'instagram',
      content: { slots: { headline: 'Winter is coming for your pipes' } },
      images: { image: { data: testPng(1600, 1200), focal: { x: 0.3, y: 0.5 } } },
    });
    expect(out.report.upscaled).toEqual([]);
    expect({ svg: sha(out.svg), png: sha(out.png) }).toMatchSnapshot();
  });

  it('tips-carousel, four slides', async () => {
    const template = await exampleTemplate('tips-carousel');
    const out = await renderCarousel({
      template,
      brand,
      platform: 'instagram',
      slides: [
        { headline: 'Before you call a plumber', body: 'Check these three things first.' },
        {
          headline: 'Is the main valve fully open?',
          body: 'A half-closed valve explains weak pressure in the whole house more often than a leak does.',
        },
        { headline: 'Clean the aerator', body: 'Unscrew the tip of the tap and rinse the mesh.' },
        { headline: 'Save this for later', body: '' },
      ],
    });
    expect(out.slides).toHaveLength(4);
    expect(out.report.overflow).toEqual([]);
    expect(out.slides.map((s) => ({ svg: sha(s.svg), png: sha(s.png) }))).toMatchSnapshot();
  });

  it('renders the same bytes twice', async () => {
    const template = await exampleTemplate('single-headline');
    const input = {
      template,
      brand,
      platform: 'instagram' as const,
      content: { slots: { headline: 'Same input, same bytes ✓ ñ é 👍' } },
    };
    const [a, b] = [await renderImage(input), await renderImage(input)];
    expect(Buffer.from(a.png).equals(Buffer.from(b.png))).toBe(true);
    expect(a.svg).toBe(b.svg);
  });
});

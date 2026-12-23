import { describe, expect, it } from 'vitest';
import { templateSchema } from '../schemas.js';

const base = {
  id: 'single-headline',
  name: 'Single image',
  format: 'image',
  sizes: { instagram: { width: 1080, height: 1350 } },
  text_slots: [{ id: 'headline', max_chars: 48 }],
  colors: { background: '#0B3D5C', text: '#FFFFFF', accent: '#F2B134' },
  font: { family: 'Inter' },
  logo: { position: 'bottom-right' },
};

const headline = {
  region: { x: 0, y: 10, w: 100, h: 50 },
  size: 96,
  min_size: 56,
  max_lines: 3,
};

describe('template layout (optional, read by the renderer)', () => {
  it('accepts a template without a layout, as before', () => {
    expect(templateSchema.safeParse(base).success).toBe(true);
  });

  it('accepts text regions, image slots and safe areas, with defaults', () => {
    const parsed = templateSchema.parse({
      ...base,
      layout: {
        text: { headline },
        images: [{ id: 'photo', region: { x: 0, y: 0, w: 100, h: 60 }, bleed: true }],
        safe_areas: { instagram: { top: 5, right: 6, bottom: 5, left: 6 } },
      },
    });
    expect(parsed.layout?.text.headline).toMatchObject({ align: 'start', role: 'body' });
    expect(parsed.layout?.images[0]).toMatchObject({ fit: 'cover', overlay: 0 });
  });

  it('rejects a layout for a slot the template does not have, and a region past its box', () => {
    const unknown = templateSchema.safeParse({ ...base, layout: { text: { subhead: headline } } });
    expect(unknown.error?.issues.map((i) => i.path.join('.'))).toContain('layout.text.subhead');
    const outside = templateSchema.safeParse({
      ...base,
      layout: { text: { headline: { ...headline, region: { x: 50, y: 0, w: 60, h: 10 } } } },
    });
    expect(outside.success).toBe(false);
  });

  it('lets a carousel lay out a slide headline and body, and a video its captions', () => {
    const carousel = templateSchema.safeParse({
      ...base,
      format: 'carousel',
      slides: { min: 3, max: 7 },
      layout: { text: { headline, body: headline } },
    });
    expect(carousel.success).toBe(true);
    const video = templateSchema.safeParse({
      ...base,
      format: 'video',
      max_duration_seconds: 30,
      layout: { text: { caption: headline, on_screen: headline } },
    });
    expect(video.success).toBe(true);
  });
});

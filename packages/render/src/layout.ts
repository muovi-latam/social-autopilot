import type { ImageLayout, Insets, Platform, Template, TextLayout } from '@social-autopilot/core';
import { imageLayoutSchema, textLayoutSchema } from '@social-autopilot/core';
import type { Box } from './images.js';
import type { Size } from './types.js';

/**
 * Default safe-area insets in percent of the canvas. Not published by the platforms: these are
 * the bands their apps cover (profile name and caption at the bottom of a Reel, the action rail
 * on the right, the grid's 3:4 crop of a 4:5 post), measured on screenshots and rounded up.
 * A template overrides them per platform with `layout.safe_areas`.
 */
const VERTICAL_VIDEO: Partial<Record<Platform, Insets>> = {
  instagram: { top: 14, right: 15, bottom: 22, left: 6 },
  facebook: { top: 14, right: 15, bottom: 22, left: 6 },
  tiktok: { top: 12, right: 16, bottom: 24, left: 6 },
  youtube: { top: 12, right: 15, bottom: 22, left: 6 },
};
const VERTICAL_DEFAULT: Insets = { top: 14, right: 16, bottom: 24, left: 6 };
const STILL: Insets = { top: 5, right: 6, bottom: 5, left: 6 };

export function safeInsets(template: Template, platform: Platform, size: Size): Insets {
  const own = template.layout?.safe_areas[platform];
  if (own) return own;
  const vertical = size.height / size.width >= 1.7;
  if (template.format === 'video' || vertical) return VERTICAL_VIDEO[platform] ?? VERTICAL_DEFAULT;
  return STILL;
}

export function safeBox(size: Size, insets: Insets): Box {
  const x = (size.width * insets.left) / 100;
  const y = (size.height * insets.top) / 100;
  return {
    x,
    y,
    w: size.width - x - (size.width * insets.right) / 100,
    h: size.height - y - (size.height * insets.bottom) / 100,
  };
}

/** Font sizes in templates are for a 1080-px short side. */
export const scaleOf = (size: Size) => Math.min(size.width, size.height) / 1080;

export function resolveSize(template: Template, platform: Platform, size?: Size): Size {
  const chosen = size ?? template.sizes[platform];
  if (!chosen) {
    throw new Error(`template "${template.id}" has no size for ${platform}`);
  }
  return chosen;
}

/** Bands kept free of text in the default layouts, in percent of the safe box. */
export interface Bands {
  top: boolean;
  bottom: boolean;
}

const BAND = 13;

const text = (value: object): TextLayout => textLayoutSchema.parse(value);
const image = (value: object): ImageLayout => imageLayoutSchema.parse(value);

function stacked(top: number, bottom: number, shares: number[]) {
  const total = shares.reduce((a, b) => a + b, 0);
  let y = top;
  return shares.map((share) => {
    const h = Math.min(((bottom - top) * share) / total, 100 - y);
    const region = { x: 0, y, w: 100, h };
    y += h;
    return region;
  });
}

/** The text layout of a template: its own `layout.text`, or a default for its format. */
export function textLayouts(
  template: Template,
  keys: string[],
  bands: Bands,
): Record<string, TextLayout> {
  const own = template.layout?.text ?? {};
  if (Object.keys(own).length > 0) return own;

  const top = bands.top ? BAND : 0;
  const bottom = bands.bottom ? 100 - BAND : 100;

  if (template.format === 'video') {
    return {
      on_screen: text({
        region: { x: 0, y: Math.max(top, 8), w: 100, h: 40 },
        align: 'center',
        valign: 'middle',
        role: 'headline',
        size: 88,
        min_size: 56,
        max_lines: 3,
        line_height: 1.1,
        panel: 'scrim',
      }),
      caption: text({
        region: { x: 0, y: 72, w: 100, h: Math.min(28, bottom - 72) },
        align: 'center',
        valign: 'bottom',
        size: 46,
        min_size: 36,
        max_lines: 2,
        line_height: 1.25,
        panel: 'scrim',
      }),
    };
  }

  if (template.format === 'carousel') {
    const [head, body] = stacked(top, bottom, [45, 55]);
    return {
      headline: text({
        region: head,
        valign: 'bottom',
        role: 'headline',
        size: 84,
        min_size: 48,
        max_lines: 4,
        line_height: 1.08,
      }),
      body: text({ region: body, size: 44, min_size: 30, max_lines: 7, line_height: 1.3 }),
    };
  }

  // A single image: the first slot is the headline, the others share the space under it.
  const [first, ...rest] = keys;
  const regions = stacked(top, bottom, [60, ...rest.map(() => 40 / rest.length)]);
  const out: Record<string, TextLayout> = {};
  if (first) {
    out[first] = text({
      region: regions[0],
      valign: rest.length > 0 ? 'bottom' : 'middle',
      role: 'headline',
      size: 96,
      min_size: 56,
      max_lines: 4,
      line_height: 1.08,
    });
  }
  rest.forEach((key, i) => {
    out[key] = text({
      region: regions[i + 1],
      size: 44,
      min_size: 30,
      max_lines: 4,
      line_height: 1.3,
    });
  });
  return out;
}

/** The image slots: the template's own, or one full-bleed picture with a darkening layer. */
export function imageLayouts(template: Template, defaultId: string): ImageLayout[] {
  const own = template.layout?.images ?? [];
  if (own.length > 0) return own;
  return [
    image({
      id: defaultId,
      region: { x: 0, y: 0, w: 100, h: 100 },
      bleed: true,
      overlay: 0.5,
    }),
  ];
}

export function regionBox(region: TextLayout['region'], within: Box): Box {
  return {
    x: within.x + (within.w * region.x) / 100,
    y: within.y + (within.h * region.y) / 100,
    w: (within.w * region.w) / 100,
    h: (within.h * region.h) / 100,
  };
}

import type { ImageLayout, Platform, Template, TextLayout } from '@social-autopilot/core';
import { contrastBehind, isLargeText } from './contrast.js';
import type { FontBook } from './fonts.js';
import type { Box } from './images.js';
import { assertSelfContainedSvg, dataUri, imageInfo, placeImage } from './images.js';
import type { Bands } from './layout.js';
import { regionBox, safeBox, safeInsets, scaleOf } from './layout.js';
import type { PlacedImage, PlacedText, Raster, Scene } from './scene.js';
import { lineRects, panelPadding } from './scene.js';
import { cleanText, fitText, isRtl } from './text.js';
import type { ImageInput, RenderBrand, RenderReport, Size } from './types.js';

export const emptyReport = (): RenderReport => ({
  fits: [],
  overflow: [],
  upscaled: [],
  contrast: [],
  missingImages: [],
  missingGlyphs: [],
  fontFallback: null,
  aiBadge: false,
});

export function mergeReports(reports: RenderReport[]): RenderReport {
  const out = emptyReport();
  for (const r of reports) {
    out.fits.push(...r.fits);
    out.overflow.push(...r.overflow);
    out.upscaled.push(...r.upscaled);
    out.contrast.push(...r.contrast);
    out.missingImages.push(...r.missingImages);
    out.missingGlyphs.push(...r.missingGlyphs);
    out.fontFallback ??= r.fontFallback;
    out.aiBadge ||= r.aiBadge;
  }
  return out;
}

/** Pictures enlarged more than this are reported: they look soft on a phone. */
export const MAX_UPSCALE = 1.5;

const round2 = (n: number) => Math.round(n * 100) / 100;

interface Logo {
  uri: string;
  width: number;
  height: number;
}

const logos = new WeakMap<Uint8Array, Logo>();

export function brandLogo(brand: RenderBrand): Logo | undefined {
  if (!brand.logo) return undefined;
  const cached = logos.get(brand.logo);
  if (cached) return cached;
  const info = imageInfo(brand.logo, true);
  if (!info) throw new Error('the logo must be an SVG with a size or viewBox, or a PNG or JPEG');
  if (info.mime === 'image/svg+xml') assertSelfContainedSvg(brand.logo);
  const logo = { uri: dataUri(info.mime, brand.logo), width: info.width, height: info.height };
  logos.set(brand.logo, logo);
  return logo;
}

export const DEFAULT_AI_LABEL = 'AI-generated';

export interface FrameSpec {
  template: Template;
  brand: RenderBrand;
  book: FontBook;
  platform: Platform;
  size: Size;
  /** Text by layout key, with the name each gets in the report. */
  texts: Array<{ key: string; label: string; text: string }>;
  layouts: Record<string, TextLayout>;
  images: ImageLayout[];
  /** Pictures by image layout id. */
  pictures: Record<string, ImageInput | undefined>;
  /** Image layout ids the media plan expects a picture for. */
  expected: Set<string>;
  /** Name prefix for image slots in the report. */
  imageLabel: (id: string) => string;
  ai: boolean;
  counter?: string;
  /** False for a video overlay: a transparent frame. */
  opaque: boolean;
  /** False for a video's background layer: the logo goes on the overlay. */
  withLogo?: boolean;
}

export function bandsFor(template: Template, hasLogo: boolean, ai: boolean, counter: boolean) {
  const logoTop = template.logo.position.startsWith('top');
  return {
    top: (hasLogo && logoTop) || ai,
    bottom: (hasLogo && !logoTop) || counter,
  } satisfies Bands;
}

/** Measures, fits and places everything of one frame, and reports what did not go well. */
export function composeFrame(spec: FrameSpec): { scene: Scene; report: RenderReport } {
  const { template, book, size } = spec;
  const report = emptyReport();
  report.fontFallback = book.fallbackFrom;
  const scale = scaleOf(size);
  const safe = safeBox(size, safeInsets(template, spec.platform, size));
  const canvas: Box = { x: 0, y: 0, w: size.width, h: size.height };
  const colors = template.colors;

  const images: PlacedImage[] = [];
  for (const slot of spec.images) {
    const input = spec.pictures[slot.id];
    const label = spec.imageLabel(slot.id);
    if (!input) {
      if (slot.required || spec.expected.has(slot.id)) {
        report.missingImages.push({ slot: label, reason: 'not provided' });
      }
      continue;
    }
    const info = imageInfo(input.data);
    if (!info) {
      report.missingImages.push({ slot: label, reason: 'unsupported format' });
      continue;
    }
    const box = regionBox(slot.region, slot.bleed ? canvas : safe);
    const place = placeImage(box, info, slot.fit, input.focal);
    if (place.scale > MAX_UPSCALE)
      report.upscaled.push({ slot: label, factor: round2(place.scale) });
    images.push({
      box,
      uri: dataUri(info.mime, input.data),
      place,
      overlay: slot.overlay,
      letterbox: colors.background,
    });
  }

  const texts: PlacedText[] = [];
  for (const { key, label, text: raw } of spec.texts) {
    const text = cleanText(raw);
    if (!text) continue;
    const layout = spec.layouts[key];
    if (!layout) {
      report.overflow.push({
        slot: label,
        fontSize: 0,
        lines: 0,
        maxLines: 0,
        minSize: 0,
        hidden: text,
      });
      continue;
    }
    const weight =
      layout.role === 'headline' ? template.font.headline_weight : template.font.body_weight;
    const missing = book.missing(text, weight);
    if (missing) report.missingGlyphs.push({ slot: label, text: missing });

    const box = regionBox(layout.region, safe);
    const size0 = layout.size * scale;
    const pad = layout.panel === 'none' ? { x: 0, y: 0 } : panelPadding(size0);
    const fit = fitText(
      text,
      {
        size: size0,
        minSize: layout.min_size * scale,
        maxLines: layout.max_lines,
        lineHeight: layout.line_height,
        weight,
        width: box.w - 2 * pad.x,
        height: box.h - 2 * pad.y,
      },
      book,
    );
    report.fits.push({ slot: label, fontSize: fit.size, lines: fit.lines.length });
    if (fit.hidden) {
      report.overflow.push({
        slot: label,
        fontSize: fit.size,
        lines: fit.lines.length,
        maxLines: layout.max_lines,
        minSize: layout.min_size * scale,
        hidden: fit.hidden,
      });
    }
    const rtl = isRtl(text);
    const align = layout.align === 'start' ? (rtl ? 'right' : 'left') : layout.align;
    texts.push({
      slot: label,
      box,
      lines: fit.lines,
      widths: fit.lines.map((l) => book.width(l, fit.size, weight)),
      size: fit.size,
      lineHeight: fit.size * layout.line_height,
      weight,
      color: colors[layout.color],
      panel:
        layout.panel === 'none'
          ? null
          : layout.panel === 'scrim'
            ? 'rgba(0,0,0,0.62)'
            : colors[layout.panel],
      align,
      valign: layout.valign,
    });
  }

  const logo = spec.withLogo === false ? undefined : brandLogo(spec.brand);
  let logoBox: Box | undefined;
  if (logo) {
    let w = (size.width * template.logo.max_width_pct) / 100;
    let h = (w * logo.height) / logo.width;
    const maxH = size.height * 0.1;
    if (h > maxH) {
      w = (w * maxH) / h;
      h = maxH;
    }
    const [vertical, horizontal] = template.logo.position.split('-');
    const x =
      horizontal === 'left'
        ? safe.x
        : horizontal === 'right'
          ? safe.x + safe.w - w
          : safe.x + (safe.w - w) / 2;
    const y = vertical === 'top' ? safe.y : safe.y + safe.h - h;
    logoBox = { x, y, w, h };
  }

  let badge: Scene['badge'];
  if (spec.ai) {
    report.aiBadge = true;
    const label = spec.brand.aiLabel?.trim() || DEFAULT_AI_LABEL;
    const fontSize = 26 * scale;
    const w = book.width(label, fontSize, 600) + 2 * 16 * scale;
    const h = fontSize * 1.3 + 2 * 8 * scale;
    const right = template.logo.position !== 'top-right';
    badge = {
      box: { x: right ? safe.x + safe.w - w : safe.x, y: safe.y, w, h },
      label,
      size: fontSize,
    };
  }

  if (spec.counter) {
    const fontSize = 30 * scale;
    const left = template.logo.position === 'bottom-right';
    const width = book.width(spec.counter, fontSize, template.font.body_weight);
    const h = fontSize * 1.2;
    texts.push({
      slot: 'counter',
      box: { x: left ? safe.x : safe.x + safe.w - width, y: safe.y + safe.h - h, w: width, h },
      lines: [spec.counter],
      widths: [width],
      size: fontSize,
      lineHeight: h,
      weight: template.font.body_weight,
      color: colors.text,
      panel: null,
      align: 'left',
      valign: 'top',
      decorative: true,
    });
  }

  const scene: Scene = {
    width: size.width,
    height: size.height,
    background: spec.opaque ? colors.background : null,
    family: book.family,
    images,
    texts,
    ...(logo && logoBox ? { logo: { box: logoBox, uri: logo.uri } } : {}),
    ...(badge ? { badge } : {}),
  };
  return { scene, report };
}

/** Fills `report.contrast` from a render of the scene without its text. */
export function measureContrast(
  scene: Scene,
  withoutText: Raster,
  report: RenderReport,
  fallbackHex: string,
): void {
  for (const t of scene.texts) {
    if (t.decorative || t.lines.length === 0) continue;
    const ratio = contrastBehind(
      withoutText.pixels,
      scene.width,
      scene.height,
      lineRects(t),
      t.color,
      fallbackHex,
    );
    const large = isLargeText(t.size, t.weight, scene.width);
    const required = large ? 3 : 4.5;
    report.contrast.push({
      slot: t.slot,
      ratio: round2(ratio),
      large,
      required,
      pass: ratio >= required,
    });
  }
}

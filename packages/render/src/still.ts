import type { MediaPlan } from '@social-autopilot/core';
import { bandsFor, brandLogo, composeFrame, measureContrast, mergeReports } from './compose.js';
import { fontBookFor } from './fonts.js';
import { imageLayouts, resolveSize, textLayouts } from './layout.js';
import { rasterise } from './scene.js';
import type {
  ImageInput,
  RenderCarouselInput,
  RenderedCarousel,
  RenderedImage,
  RenderImageInput,
} from './types.js';

const planned = (plan: MediaPlan | undefined) =>
  (plan?.slots ?? []).filter((slot) => slot.source !== 'none');

/**
 * Renders a single image from a template: text auto-fitted to its slots, pictures cropped to
 * their focal point, the logo, and the AI badge whenever a picture is generated.
 */
export async function renderImage(input: RenderImageInput): Promise<RenderedImage> {
  const { template, brand, platform, content } = input;
  if (template.format !== 'image') {
    throw new Error(`template "${template.id}" is a ${template.format}, not an image`);
  }
  const size = resolveSize(template, platform, input.size);
  const book = await fontBookFor(template.font.family, brand.fonts);
  const images = imageLayouts(template, 'image');
  const ids = new Set(images.map((i) => i.id));
  const pictures: Record<string, ImageInput | undefined> = { ...input.images };
  const expected = new Set<string>();
  let ai = Object.values(input.images ?? {}).some((p) => p.aiGenerated === true);
  for (const slot of planned(content.mediaPlan)) {
    // A plan slot with another name than the layout's single picture means that picture.
    const id = ids.has(slot.slot) ? slot.slot : images.length === 1 ? images[0]?.id : undefined;
    if (!id) continue;
    expected.add(id);
    if (!pictures[id] && input.images?.[slot.slot]) pictures[id] = input.images[slot.slot];
    if (slot.source === 'generate') ai = true;
  }

  const keys = template.text_slots.map((s) => s.id);
  const { scene, report } = composeFrame({
    template,
    brand,
    book,
    platform,
    size,
    texts: Object.entries(content.slots).map(([key, text]) => ({ key, label: key, text })),
    layouts: textLayouts(template, keys, bandsFor(template, !!brandLogo(brand), ai, false)),
    images,
    pictures,
    expected,
    imageLabel: (id) => id,
    ai,
    opaque: true,
  });
  const [full, withoutText] = await Promise.all([
    rasterise(scene, book),
    rasterise(scene, book, true),
  ]);
  measureContrast(scene, withoutText, report, template.colors.background);
  return { png: full.png, svg: full.svg, width: size.width, height: size.height, report };
}

const SLIDE_SLOT = /^(slide-\d+|cover)$/;

/**
 * Renders every slide of a carousel: the slide's headline and body, its picture
 * (`slide-N`, or `cover` for the first), the slide number, the logo and the AI badge on each
 * slide whose picture is generated.
 */
export async function renderCarousel(input: RenderCarouselInput): Promise<RenderedCarousel> {
  const { template, brand, platform, slides } = input;
  if (template.format !== 'carousel') {
    throw new Error(`template "${template.id}" is a ${template.format}, not a carousel`);
  }
  if (slides.length === 0) throw new Error('a carousel needs at least one slide');
  const size = resolveSize(template, platform, input.size);
  const book = await fontBookFor(template.font.family, brand.fonts);
  const images = imageLayouts(template, 'image');
  const plan = planned(input.mediaPlan);
  // A generated picture the plan does not tie to one slide: label every slide.
  const aiEverywhere = plan.some((s) => s.source === 'generate' && !SLIDE_SLOT.test(s.slot));
  const hasLogo = !!brandLogo(brand);

  const rendered: RenderedImage[] = [];
  for (const [index, slide] of slides.entries()) {
    const n = index + 1;
    const keysForSlide = [`slide-${n}`, ...(n === 1 ? ['cover'] : [])];
    const pictureFor = (layoutId: string, first: boolean) => {
      const own = input.images?.[`slide-${n}-${layoutId}`];
      if (own || !first) return own;
      for (const key of keysForSlide) if (input.images?.[key]) return input.images[key];
      return undefined;
    };
    const pictures: Record<string, ImageInput | undefined> = {};
    images.forEach((layout, i) => (pictures[layout.id] = pictureFor(layout.id, i === 0)));
    const slidePlan = plan.filter((s) => keysForSlide.includes(s.slot));
    const expected = new Set<string>(slidePlan.length > 0 && images[0] ? [images[0].id] : []);
    const ai =
      aiEverywhere ||
      slidePlan.some((s) => s.source === 'generate') ||
      Object.values(pictures).some((p) => p?.aiGenerated === true);

    const counter = `${n}/${slides.length}`;
    const { scene, report } = composeFrame({
      template,
      brand,
      book,
      platform,
      size,
      texts: [
        { key: 'headline', label: `slide ${n} headline`, text: slide.headline },
        { key: 'body', label: `slide ${n} body`, text: slide.body },
      ],
      layouts: textLayouts(template, ['headline', 'body'], bandsFor(template, hasLogo, ai, true)),
      images,
      pictures,
      expected,
      imageLabel: (id) => (images.length === 1 ? `slide-${n}` : `slide-${n}-${id}`),
      ai,
      counter,
      opaque: true,
    });
    const [full, withoutText] = await Promise.all([
      rasterise(scene, book),
      rasterise(scene, book, true),
    ]);
    measureContrast(scene, withoutText, report, template.colors.background);
    rendered.push({ png: full.png, svg: full.svg, width: size.width, height: size.height, report });
  }
  return { slides: rendered, report: mergeReports(rendered.map((s) => s.report)) };
}

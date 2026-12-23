import { z } from 'zod';
import { platformSchema } from '../domain.js';

const ALLOWED_REGEX_FLAGS = /^[imsu]*$/;

/** Conditions under which a disclosure must appear in the post text. */
export const disclosureConditionSchema = z.enum(['ai_image', 'ai_video', 'ai_text', 'sponsored']);
export type DisclosureCondition = z.infer<typeof disclosureConditionSchema>;

export const bannedClaimSchema = z
  .object({
    id: z.string().min(1),
    pattern: z.string().min(1),
    flags: z
      .string()
      .regex(ALLOWED_REGEX_FLAGS, 'only the flags i, m, s and u are allowed')
      .default('i'),
    message: z.string().min(1),
  })
  .superRefine((claim, ctx) => {
    try {
      new RegExp(claim.pattern, claim.flags);
    } catch (error) {
      ctx.addIssue({
        code: 'custom',
        path: ['pattern'],
        message: `invalid regular expression: ${(error as Error).message}`,
      });
    }
  });
export type BannedClaim = z.infer<typeof bannedClaimSchema>;

export const requiredDisclosureSchema = z.object({
  when: disclosureConditionSchema,
  text: z.string().min(1),
});
export type RequiredDisclosure = z.infer<typeof requiredDisclosureSchema>;

const contactModeSchema = z.enum(['allow', 'forbid', 'allowlist']);

/**
 * What contact data a post may contain. `allowlist` accepts only the domains in
 * `allowed_domains` (and their subdomains), for e-mail addresses and links.
 */
export const contactDataPolicySchema = z
  .object({
    phone: z.enum(['allow', 'forbid']).default('forbid'),
    email: contactModeSchema.default('forbid'),
    url: contactModeSchema.default('forbid'),
    allowed_domains: z.array(z.string().min(1).toLowerCase()).default([]),
  })
  .superRefine((policy, ctx) => {
    const usesAllowlist = policy.email === 'allowlist' || policy.url === 'allowlist';
    if (usesAllowlist && policy.allowed_domains.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['allowed_domains'],
        message: 'allowlist mode needs at least one allowed domain',
      });
    }
  });
export type ContactDataPolicy = z.infer<typeof contactDataPolicySchema>;

/**
 * A topic the planner must never propose. `keywords` let the rule check catch it
 * in a draft as well.
 */
export const offLimitsTopicSchema = z.object({
  topic: z.string().min(1),
  keywords: z.array(z.string().min(1)).default([]),
});
export type OffLimitsTopic = z.infer<typeof offLimitsTopicSchema>;

export const brandRulesSchema = z
  .object({
    banned_words: z.array(z.string().min(1)).default([]),
    banned_claims: z.array(bannedClaimSchema).default([]),
    required_disclosures: z.array(requiredDisclosureSchema).default([]),
    contact_data: contactDataPolicySchema.default({
      phone: 'forbid',
      email: 'forbid',
      url: 'forbid',
      allowed_domains: [],
    }),
    off_limits_topics: z.array(offLimitsTopicSchema).default([]),
    never_mention: z.array(z.string().min(1)).default([]),
  })
  .strict();
export type BrandRules = z.infer<typeof brandRulesSchema>;
/** The rules as written in rules.yaml, before defaults are applied. */
export type BrandRulesInput = z.input<typeof brandRulesSchema>;

export const audienceSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase letters, digits and dashes'),
  description: z.string().min(1),
  platforms: z.array(platformSchema).min(1),
  language: z.string().min(2),
  /** Posts for this audience should end with a call to action (a quality check, never blocking). */
  cta: z.boolean().default(false),
});
export type Audience = z.infer<typeof audienceSchema>;

export const audiencesFileSchema = z
  .object({ audiences: z.array(audienceSchema).min(1) })
  .strict()
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    file.audiences.forEach((audience, index) => {
      if (seen.has(audience.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['audiences', index, 'id'],
          message: `duplicate audience id "${audience.id}"`,
        });
      }
      seen.add(audience.id);
    });
  });

const hexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'a colour like #1A2B3C');

export const templateFormatSchema = z.enum(['image', 'carousel', 'video']);
export type TemplateFormat = z.infer<typeof templateFormatSchema>;

export const sizeSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

export const textSlotSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_]*$/, 'lowercase letters, digits and underscores'),
  max_chars: z.number().int().positive(),
  required: z.boolean().default(true),
});
export type TextSlot = z.infer<typeof textSlotSchema>;

export const logoPositionSchema = z.enum([
  'top-left',
  'top-center',
  'top-right',
  'bottom-left',
  'bottom-center',
  'bottom-right',
]);

// --- Layout (optional; read by packages/render) --------------------------------------
// Every box is in percent. A region is relative to the platform's safe box (the canvas minus
// the safe-area insets), unless it is an image with `bleed`, which is relative to the canvas.
// Font sizes are in pixels for a canvas whose short side is 1080 px and scale with it.

const percentSchema = z.number().min(0).max(100);

export const regionSchema = z
  .object({ x: percentSchema, y: percentSchema, w: percentSchema, h: percentSchema })
  .refine((r) => r.w > 0 && r.h > 0, 'w and h must be greater than 0')
  .refine((r) => r.x + r.w <= 100 && r.y + r.h <= 100, 'the region must fit inside its box');
export type Region = z.infer<typeof regionSchema>;

export const insetsSchema = z.object({
  top: percentSchema,
  right: percentSchema,
  bottom: percentSchema,
  left: percentSchema,
});
export type Insets = z.infer<typeof insetsSchema>;

export const textLayoutSchema = z
  .object({
    region: regionSchema,
    /** `start` follows the text's direction (right for Hebrew or Arabic). */
    align: z.enum(['start', 'left', 'center', 'right']).default('start'),
    valign: z.enum(['top', 'middle', 'bottom']).default('top'),
    /** `headline` uses font.headline_weight, `body` font.body_weight. */
    role: z.enum(['headline', 'body']).default('body'),
    size: z.number().positive(),
    /** The text shrinks down to this size to fit; below it the overflow is reported. */
    min_size: z.number().positive(),
    max_lines: z.number().int().positive(),
    line_height: z.number().min(0.8).max(3).default(1.2),
    color: z.enum(['text', 'accent', 'background']).default('text'),
    /** A solid box behind the text; `scrim` is a translucent dark box. */
    panel: z.enum(['none', 'background', 'accent', 'text', 'scrim']).default('none'),
  })
  .refine((t) => t.min_size <= t.size, 'min_size is greater than size');
export type TextLayout = z.infer<typeof textLayoutSchema>;

export const imageLayoutSchema = z.object({
  id: z.string().min(1),
  region: regionSchema,
  /** The region is relative to the whole canvas instead of the safe box. */
  bleed: z.boolean().default(false),
  fit: z.enum(['cover', 'contain']).default('cover'),
  required: z.boolean().default(false),
  /** Darkens the picture (0 to 1) so text on top of it stays readable. */
  overlay: z.number().min(0).max(1).default(0),
});
export type ImageLayout = z.infer<typeof imageLayoutSchema>;

export const templateLayoutSchema = z
  .object({
    /**
     * By text slot id. Carousels also take `headline` and `body` (a slide's two parts); videos
     * `on_screen` (a beat's card) and `caption` (the burned-in subtitles).
     */
    text: z.record(z.string(), textLayoutSchema).default({}),
    images: z.array(imageLayoutSchema).default([]),
    /** Overrides the renderer's default safe-area insets for a platform. */
    safe_areas: z.partialRecord(platformSchema, insetsSchema).default({}),
  })
  .strict();
export type TemplateLayout = z.infer<typeof templateLayoutSchema>;

export const templateSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase letters, digits and dashes'),
    name: z.string().min(1),
    format: templateFormatSchema,
    sizes: z.partialRecord(platformSchema, sizeSchema),
    text_slots: z.array(textSlotSchema).min(1),
    colors: z.object({
      background: hexColorSchema,
      text: hexColorSchema,
      accent: hexColorSchema,
    }),
    font: z.object({
      family: z.string().min(1),
      headline_weight: z.number().int().min(100).max(900).default(700),
      body_weight: z.number().int().min(100).max(900).default(400),
    }),
    logo: z.object({
      position: logoPositionSchema,
      max_width_pct: z.number().positive().max(100).default(20),
    }),
    slides: z.object({ min: z.number().int().min(2), max: z.number().int().max(20) }).optional(),
    max_duration_seconds: z.number().positive().optional(),
    /** Where each text slot and picture goes; without it the renderer uses a default layout. */
    layout: templateLayoutSchema.optional(),
  })
  .strict()
  .superRefine((template, ctx) => {
    if (Object.keys(template.sizes).length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['sizes'],
        message: 'needs a size for at least one platform',
      });
    }
    if (template.format === 'carousel' && !template.slides) {
      ctx.addIssue({
        code: 'custom',
        path: ['slides'],
        message: 'a carousel needs slides.min and slides.max',
      });
    }
    if (template.slides && template.slides.min > template.slides.max) {
      ctx.addIssue({
        code: 'custom',
        path: ['slides'],
        message: 'slides.min is greater than slides.max',
      });
    }
    if (template.format === 'video' && template.max_duration_seconds === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['max_duration_seconds'],
        message: 'a video needs max_duration_seconds',
      });
    }
    const slotIds = new Set<string>();
    template.text_slots.forEach((slot, index) => {
      if (slotIds.has(slot.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['text_slots', index, 'id'],
          message: `duplicate slot id "${slot.id}"`,
        });
      }
      slotIds.add(slot.id);
    });
    if (template.layout) {
      const allowed = new Set(slotIds);
      if (template.format === 'carousel') ['headline', 'body'].forEach((id) => allowed.add(id));
      if (template.format === 'video') ['on_screen', 'caption'].forEach((id) => allowed.add(id));
      for (const id of Object.keys(template.layout.text)) {
        if (!allowed.has(id)) {
          ctx.addIssue({
            code: 'custom',
            path: ['layout', 'text', id],
            message: `no text slot "${id}" in this template`,
          });
        }
      }
      const imageIds = new Set<string>();
      template.layout.images.forEach((image, index) => {
        if (imageIds.has(image.id)) {
          ctx.addIssue({
            code: 'custom',
            path: ['layout', 'images', index, 'id'],
            message: `duplicate image slot id "${image.id}"`,
          });
        }
        imageIds.add(image.id);
      });
    }
  });
export type Template = z.infer<typeof templateSchema>;

export interface BrandKit {
  /** The brand folder's name. */
  id: string;
  /** voice.md, as written. */
  voice: string;
  rules: BrandRules;
  audiences: Audience[];
  templates: Template[];
}

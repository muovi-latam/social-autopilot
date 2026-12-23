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

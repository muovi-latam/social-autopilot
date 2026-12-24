import { z } from 'zod';
import { platformSchema, publishModeSchema } from './domain.js';

/**
 * What the setup checklist shows (issue #45): the `setup_status` tool of the assistant and the
 * web app's "Set up" page read the same thing (`GET /setup`). Names of settings only, never
 * their values.
 */

export const setupStepIdSchema = z.enum([
  'brand',
  'ai',
  'sources',
  'platforms',
  'photos',
  'first_week',
]);
export type SetupStepId = z.infer<typeof setupStepIdSchema>;

export const kitSourceSchema = z.enum(['example', 'data_folder', 'configured']);
export type KitSource = z.infer<typeof kitSourceSchema>;

export const setupStepSchema = z.object({
  id: setupStepIdSchema,
  label: z.string(),
  done: z.boolean(),
  /** Not needed to use the app (AI keys: the assistant can write the text). */
  optional: z.boolean(),
  /** What is set, or what is missing and how to do it. */
  detail: z.string(),
  /** Where to do it: a page of the app (`#/library`) or a documentation address. */
  link: z.string(),
});
export type SetupStep = z.infer<typeof setupStepSchema>;

export const setupStatusSchema = z.object({
  brand: z.object({
    name: z.string(),
    slug: z.string(),
    kitDir: z.string(),
    /** The committed fictional kit (no kit of the person's own yet). */
    isExample: z.boolean(),
    /** The example, a kit created in the data folder, or the folder BRAND_KIT_DIR names. */
    source: kitSourceSchema,
    /**
     * What is still to be written, for the assistant to ask about: TODO markers in voice.md, no
     * audience described, no banned words or claims. Empty when the kit is filled in.
     */
    missing: z.array(z.string()),
    audiences: z.number().int(),
    templates: z.number().int(),
  }),
  ai: z.object({
    steps: z.array(
      z.object({
        step: z.string(),
        available: z.boolean(),
        provider: z.string().nullable(),
        model: z.string().nullable(),
        problem: z.string().nullable(),
      }),
    ),
    /** The environment variables the models config names, and whether each is set. */
    /** Key names only, set or not, and where the value comes from; never the value. */
    keys: z.array(
      z.object({
        name: z.string(),
        set: z.boolean(),
        from: z.enum(['environment', 'keychain']).nullable(),
      }),
    ),
  }),
  sources: z.object({
    configured: z.array(
      z.object({
        id: z.string(),
        plugin: z.string(),
        problem: z.string().nullable(),
        lastRun: z
          .object({
            status: z.string(),
            at: z.string(),
            signalsCreated: z.number().int(),
            error: z.string().nullable(),
          })
          .nullable(),
      }),
    ),
    problems: z.array(z.string()),
    /** Signals stored in the last 14 days, team notes and the assistant's research included. */
    recentSignals: z.number().int(),
  }),
  platforms: z.object({
    publishingEnabled: z.boolean(),
    connections: z.array(
      z.object({
        platform: platformSchema,
        mode: publishModeSchema,
        apiAvailable: z.boolean(),
        health: z.string(),
      }),
    ),
  }),
  photos: z.object({ usable: z.number().int(), total: z.number().int() }),
  firstWeek: z.object({
    weekStart: z.string(),
    proposed: z.number().int(),
    approved: z.number().int(),
    posts: z.number().int(),
  }),
  steps: z.array(setupStepSchema),
  /** The first step not done (optional ones last), or null when everything is. */
  next: setupStepIdSchema.nullable(),
});
export type SetupStatus = z.infer<typeof setupStatusSchema>;

/** `POST /approval-links/redeem`: which post and version the link opens. */
export const redeemApprovalLinkBodySchema = z
  .object({ token: z.string().min(1).max(200) })
  .strict();
export const redeemApprovalLinkResponseSchema = z.object({
  postId: z.string().uuid(),
  postVersionId: z.string().uuid(),
  versionNumber: z.number().int().positive(),
});
export type RedeemApprovalLinkResponse = z.infer<typeof redeemApprovalLinkResponseSchema>;

/**
 * `GET /brands`: the brand kits of the data folder, for the header's brand switch. `canSwitch`
 * is false when BRAND_KIT_DIR names the kit (it wins) or the app cannot restart itself.
 */
export const brandKitsResponseSchema = z.object({
  active: z.string(),
  source: kitSourceSchema,
  brands: z.array(z.object({ slug: z.string(), name: z.string(), active: z.boolean() })),
  canSwitch: z.boolean(),
  /** Why switching is not possible here, or how it applies. */
  note: z.string().nullable(),
});
export type BrandKitsResponse = z.infer<typeof brandKitsResponseSchema>;

/** `POST /brands`: start a brand kit of one's own, from a blank skeleton. */
export const createBrandKitBodySchema = z
  .object({
    name: z.string().min(1).max(120),
    slug: z.string().max(48).optional(),
    language: z.string().min(2).max(35),
    timeZone: z.string().min(1).max(64),
  })
  .strict();
export type CreateBrandKitBody = z.infer<typeof createBrandKitBodySchema>;

/** `POST /brands` and `POST /brands/active`: the brand made active and when it applies. */
export const brandChangeResponseSchema = z.object({
  slug: z.string(),
  name: z.string(),
  dir: z.string(),
  /** `restarting`: the app starts again on it in a moment; else after a restart. */
  applies: z.enum(['restarting', 'next_call', 'restart_required']),
  note: z.string(),
});
export type BrandChangeResponse = z.infer<typeof brandChangeResponseSchema>;

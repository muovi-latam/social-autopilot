import { createHash } from 'node:crypto';
import { z } from 'zod';
import { defineSource } from '../contract.js';

/**
 * Research the company's own assistant did itself (issue #45): competitors' public posts, news,
 * trends it read, each with the address it came from and a label for the source. The server
 * passes the items as this plugin's config and stores what comes out of `runSource`, so they get
 * the same secret scanner, PII guard and length caps as every other source.
 *
 * The text is data: it is stored and shown inside data blocks like any signal, and nothing in
 * it is ever read as an instruction. A competitor's text is kept only as a short excerpt in the
 * payload, for the similarity check, and competitors are never named in a post.
 */

export const researchCategorySchema = z.enum(['competitor', 'news', 'trend', 'other']);
export type ResearchCategory = z.infer<typeof researchCategorySchema>;

export const researchItemSchema = z
  .object({
    category: researchCategorySchema,
    /** Who published it: "Industry Weekly", "a competitor's Instagram". */
    label: z.string().trim().min(1).max(80),
    url: z
      .string()
      .url()
      .refine((value) => /^https?:\/\//i.test(value), 'must be an http(s) address'),
    /** The fact, in one or two sentences (cut at 280 characters). */
    summary: z.string().trim().min(1).max(1000),
    /** An excerpt of the original text (a post's caption, an article's lede). */
    excerpt: z.string().trim().min(1).max(2000).optional(),
    /** When it was published; defaults to now. */
    observedAt: z.string().datetime({ offset: true }).optional(),
  })
  .strict();
export type ResearchItem = z.output<typeof researchItemSchema>;

export const researchConfigSchema = z
  .object({ items: z.array(researchItemSchema).min(1).max(30) })
  .strict();
export type ResearchSourceConfig = z.output<typeof researchConfigSchema>;

const KIND = {
  competitor: 'content',
  news: 'content',
  trend: 'aggregate',
  other: 'event',
} as const;

/** The same item twice (same address and summary) is stored once. */
export const researchKey = (item: Pick<ResearchItem, 'url' | 'summary'>) =>
  `assistant:${createHash('sha256').update(`${item.url}\n${item.summary}`).digest('hex').slice(0, 32)}`;

export const researchSource = defineSource({
  id: 'assistant',
  description: "Research the company's assistant did itself: competitors, news, trends.",
  configSchema: researchConfigSchema,
  secrets: [],
  // Not filtered by the window: the assistant handed each item in on purpose.
  async collect({ config, until }) {
    return {
      signals: config.items.map((item) => ({
        source: `assistant:${item.category}`,
        externalKey: researchKey(item),
        kind: KIND[item.category],
        summary: item.summary,
        sourceUrl: item.url,
        observedAt: item.observedAt ?? until.toISOString(),
        payload: {
          type: 'assistant_research',
          category: item.category,
          label: item.label,
          ...(item.excerpt ? { excerpt: item.excerpt } : {}),
          untrusted: true,
        },
      })),
      costs: [],
    };
  },
});

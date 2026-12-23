import { createHash } from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';
import { z } from 'zod';
import { defineSource, type SignalInput, type SourceWarning } from '../contract.js';
import { collapseWhitespace, stripHtml, truncate } from '../text.js';

/**
 * Feed source: a blog, website, newsletter archive or news feed, as RSS 2.0,
 * RSS 1.0 (RDF) or Atom 1.0. Each item in the window becomes a `content` signal
 * with its link, so any claim taken from it can be traced (docs/how-it-works.md,
 * "News and trends").
 *
 * Feed text is data, never instructions; the planner marks it as such in prompts.
 *
 * XML is parsed with fast-xml-parser: pure JavaScript, no native code, widely used
 * and actively maintained, and it never fetches external entities or DTDs. Feeds
 * that declare their own entities are refused outright, so entity-expansion bombs
 * never reach the parser.
 */

export const rssConfigSchema = z
  .object({
    url: z
      .string()
      .url()
      .regex(/^https?:\/\//i, 'must be http(s)'),
    /** Shown in the payload, e.g. "Company blog" or "Industry news". */
    label: z.string().min(1).max(80).optional(),
    /** Keep an item when its title or text contains any of these (case and accent insensitive). */
    keywords: z.array(z.string().min(1).max(80)).max(100).default([]),
    excludeKeywords: z.array(z.string().min(1).max(80)).max(100).default([]),
    maxItems: z.number().int().min(1).max(200).default(20),
  })
  .strict();
export type RssSourceConfig = z.output<typeof rssConfigSchema>;

export interface FeedItem {
  id: string;
  title: string;
  link: string | undefined;
  date: string | undefined;
  text: string;
  categories: string[];
}

export interface ParsedFeed {
  format: 'rss' | 'rdf' | 'atom';
  title: string | undefined;
  items: FeedItem[];
}

const MAX_FEED_BYTES = 2 * 1024 * 1024;
const EXCERPT_CHARS = 500;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  processEntities: true,
  htmlEntities: false,
  isArray: (name) => ['item', 'entry', 'link', 'category'].includes(name),
});

/** Text of a node that may be a string, an object with #text, or an array of either. */
function textOf(node: unknown): string | undefined {
  if (node === undefined || node === null) return undefined;
  if (typeof node === 'string') return node;
  if (typeof node === 'number' || typeof node === 'boolean') return String(node);
  if (Array.isArray(node)) return textOf(node[0]);
  if (typeof node === 'object' && '#text' in node) return textOf(node['#text']);
  return undefined;
}

function asArray(node: unknown): unknown[] {
  if (node === undefined || node === null) return [];
  return Array.isArray(node) ? node : [node];
}

function record(node: unknown): Record<string, unknown> {
  return typeof node === 'object' && node !== null && !Array.isArray(node)
    ? (node as Record<string, unknown>)
    : {};
}

function isoDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const time = new Date(value.trim()).getTime();
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}

function atomLink(node: unknown): string | undefined {
  const links = asArray(node).map(record);
  const alternate =
    links.find((l) => l['@_rel'] === undefined || l['@_rel'] === 'alternate') ?? links[0];
  const href = alternate?.['@_href'];
  return typeof href === 'string' ? href : textOf(node);
}

function plain(node: unknown): string {
  const value = textOf(node);
  return value ? stripHtml(value) : '';
}

export class FeedParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FeedParseError';
  }
}

export function parseFeed(xml: string): ParsedFeed {
  if (/<!ENTITY/i.test(xml)) throw new FeedParseError('Feed declares XML entities; refused.');
  let doc: Record<string, unknown>;
  try {
    doc = record(parser.parse(xml));
  } catch (error) {
    throw new FeedParseError(`Not well-formed XML: ${(error as Error).message}`);
  }

  if (doc.feed) {
    const feed = record(doc.feed);
    return {
      format: 'atom',
      title: plain(feed.title) || undefined,
      items: asArray(feed.entry).map((raw) => {
        const entry = record(raw);
        const link = atomLink(entry.link);
        const title = plain(entry.title);
        return {
          id: textOf(entry.id) ?? link ?? title,
          title,
          link,
          date: isoDate(textOf(entry.published) ?? textOf(entry.updated)),
          text: plain(entry.summary) || plain(entry.content),
          categories: asArray(entry.category)
            .map((c) => record(c)['@_term'] ?? textOf(c))
            .filter((c): c is string => typeof c === 'string'),
        };
      }),
    };
  }

  const rdf = doc['rdf:RDF'] ? record(doc['rdf:RDF']) : undefined;
  const channel = record(rdf ? rdf.channel : record(doc.rss).channel);
  const rawItems = rdf ? asArray(rdf.item) : asArray(channel.item);
  if (!rdf && !doc.rss) throw new FeedParseError('Neither RSS nor Atom.');
  return {
    format: rdf ? 'rdf' : 'rss',
    title: plain(channel.title) || undefined,
    items: rawItems.map((raw) => {
      const item = record(raw);
      const link = textOf(item.link);
      const title = plain(item.title);
      return {
        id: textOf(item.guid) ?? link ?? title,
        title,
        link,
        date: isoDate(textOf(item.pubDate) ?? textOf(item['dc:date'])),
        text: plain(item.description) || plain(item['content:encoded']),
        categories: asArray(item.category)
          .map((c) => textOf(c))
          .filter((c): c is string => typeof c === 'string'),
      };
    }),
  };
}

/** Lower case, accents removed: "Inflación" matches "inflacion". */
function fold(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

export const rssSource = defineSource({
  id: 'rss',
  description: 'Items from an RSS or Atom feed: your blog, newsletter, press page or news.',
  configSchema: rssConfigSchema,
  secrets: [],
  async collect({ config, since, until, signal, fetch }) {
    const warnings: SourceWarning[] = [];
    const response = await fetch(config.url, {
      headers: {
        accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8',
        'user-agent': 'social-autopilot-sources',
      },
      signal,
      redirect: 'follow',
    });
    if (!response.ok) throw new Error(`Feed responded ${response.status}`);
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_FEED_BYTES) {
      await response.body?.cancel();
      throw new Error('Feed is larger than 2 MB');
    }
    const xml = await response.text();
    if (Buffer.byteLength(xml) > MAX_FEED_BYTES) throw new Error('Feed is larger than 2 MB');

    const feed = parseFeed(xml);
    const keywords = config.keywords.map(fold);
    const excluded = config.excludeKeywords.map(fold);
    let undated = 0;

    const kept = feed.items
      .filter((item) => {
        if (!item.date) {
          undated++;
          return false;
        }
        const time = new Date(item.date).getTime();
        if (time < since.getTime() || time >= until.getTime()) return false;
        const haystack = fold(`${item.title} ${item.text} ${item.categories.join(' ')}`);
        if (keywords.length > 0 && !keywords.some((k) => haystack.includes(k))) return false;
        return !excluded.some((k) => haystack.includes(k));
      })
      .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''))
      .slice(0, config.maxItems);

    if (undated > 0) {
      warnings.push({
        code: 'feed_items_undated',
        message: `${undated} feed item(s) had no date and were skipped.`,
      });
    }

    const signals: SignalInput[] = kept.map((item) => {
      const excerpt = truncate(collapseWhitespace(item.text), EXCERPT_CHARS);
      const title = item.title || truncate(excerpt, 120);
      const id = createHash('sha256').update(`${config.url}\n${item.id}`).digest('hex');
      return {
        source: 'rss',
        externalKey: `rss:${id.slice(0, 40)}`,
        kind: 'content',
        summary: excerpt && excerpt !== title ? `${title} — ${excerpt}` : title,
        ...(item.link && /^https?:\/\//i.test(item.link) ? { sourceUrl: item.link } : {}),
        observedAt: item.date ?? '',
        payload: {
          type: 'feed_item',
          feedUrl: config.url,
          feedTitle: config.label ?? feed.title ?? null,
          title: item.title,
          excerpt,
          categories: item.categories.slice(0, 10),
        },
      };
    });

    return {
      signals,
      warnings,
      costs: [{ provider: 'rss', unit: 'requests', units: 1, usd: 0 }],
    };
  },
});

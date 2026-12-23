import { describe, expect, it } from 'vitest';
import { fixture, noSleep, stubFetch } from '../../__tests__/helpers.js';
import { runSource } from '../../runSource.js';
import { FeedParseError, parseFeed, rssSource } from '../rss.js';

const since = new Date('2026-12-14T00:00:00Z');
const until = new Date('2026-12-21T00:00:00Z');

const feedFetch = (body: string, contentType = 'application/rss+xml') =>
  stubFetch([
    (url) =>
      url.hostname.endsWith('example.com') || url.hostname.endsWith('example.org')
        ? new Response(body, { headers: { 'content-type': contentType } })
        : undefined,
  ]);

const collect = (body: string, config: Record<string, unknown> = {}) =>
  runSource(rssSource, {
    config: { url: 'https://blog.example.com/feed.xml', ...config },
    since,
    until,
    fetch: feedFetch(body).fetch,
    sleep: noSleep,
  });

describe('parseFeed', () => {
  it('parses RSS 2.0 items, stripping HTML and scripts', () => {
    const feed = parseFeed(fixture('blog.rss.xml'));
    expect(feed.format).toBe('rss');
    expect(feed.title).toBe('Acme Shop blog');
    expect(feed.items).toHaveLength(4);
    expect(feed.items[0]).toEqual({
      id: 'post-301',
      title: 'Recurring orders are here',
      link: 'https://blog.example.com/recurring-orders',
      date: '2026-12-18T14:00:00.000Z',
      text: 'Team accounts can now set up recurring orders & skip a week.',
      categories: ['Product'],
    });
    expect(feed.items[3]?.date).toBeUndefined();
  });

  it('parses Atom entries, picking the alternate link and published date', () => {
    const feed = parseFeed(fixture('news.atom.xml'));
    expect(feed.format).toBe('atom');
    expect(feed.title).toBe('Fictional Retail News');
    expect(feed.items[0]).toEqual({
      id: 'urn:uuid:5f1c2e2a-0000-4000-8000-000000000002',
      title: 'Inflación de diciembre: los precios de embalaje bajan',
      link: 'https://news.example.org/embalaje-diciembre',
      date: '2026-12-19T08:00:00.000Z',
      text: 'Packaging costs fell for the second month.',
      categories: ['retail'],
    });
    // No <published>: falls back to <updated>; no <summary>: falls back to <content>.
    expect(feed.items[1]).toMatchObject({
      link: 'https://news.example.org/sports',
      date: '2026-12-17T08:00:00.000Z',
      text: 'Nothing to do with retail.',
    });
  });

  it('parses RSS 1.0 (RDF) with dc:date', () => {
    const feed = parseFeed(`<?xml version="1.0"?>
      <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
        <channel><title>Old style</title></channel>
        <item><title>One</title><link>https://example.com/1</link><dc:date>2026-12-16T10:00:00Z</dc:date></item>
      </rdf:RDF>`);
    expect(feed.format).toBe('rdf');
    expect(feed.items[0]).toMatchObject({ title: 'One', date: '2026-12-16T10:00:00.000Z' });
  });

  it('refuses feeds that declare entities', () => {
    const bomb = `<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;">]><rss><channel><title>&b;</title></channel></rss>`;
    expect(() => parseFeed(bomb)).toThrow(FeedParseError);
  });

  it('refuses documents that are neither RSS nor Atom', () => {
    expect(() => parseFeed('<html><body>hi</body></html>')).toThrow(FeedParseError);
  });
});

describe('rss source', () => {
  it('turns items in the window into content signals, newest first', async () => {
    const result = await collect(fixture('blog.rss.xml'));
    expect(result.signals.map((s) => s.payload.title)).toEqual([
      'Recurring orders are here',
      'Our holiday opening hours',
    ]);
    expect(result.signals[0]).toMatchObject({
      source: 'rss',
      kind: 'content',
      sourceUrl: 'https://blog.example.com/recurring-orders',
      observedAt: '2026-12-18T14:00:00.000Z',
      summary:
        'Recurring orders are here — Team accounts can now set up recurring orders & skip a week.',
    });
    expect(result.signals[0]?.externalKey).toMatch(/^rss:[0-9a-f]{40}$/);
    expect(result.warnings.map((w) => w.code)).toContain('feed_items_undated');
    expect(result.costs).toEqual([
      { provider: 'rss', unit: 'requests', units: 1, usd: 0, step: 'collect' },
    ]);
  });

  it('redacts contact details found in a feed item', async () => {
    const result = await collect(fixture('blog.rss.xml'));
    const serialised = JSON.stringify(result.signals);
    expect(serialised).not.toContain('help@example.com');
    expect(serialised).not.toContain('555 010 0199');
    expect(result.signals[1]?.summary).toContain('[REDACTED:email]');
    expect(result.signals[1]?.summary).toContain('[REDACTED:phone]');
  });

  it('keeps only items matching a keyword, ignoring case and accents', async () => {
    const result = await collect(fixture('news.atom.xml'), {
      url: 'https://news.example.org/feed.atom',
      keywords: ['INFLACION'],
    });
    expect(result.signals.map((s) => s.payload.title)).toEqual([
      'Inflación de diciembre: los precios de embalaje bajan',
    ]);
  });

  it('drops items matching an excluded keyword and caps the count', async () => {
    const excluded = await collect(fixture('blog.rss.xml'), { excludeKeywords: ['holiday'] });
    expect(excluded.signals.map((s) => s.payload.title)).toEqual(['Recurring orders are here']);
    const capped = await collect(fixture('blog.rss.xml'), { maxItems: 1 });
    expect(capped.signals).toHaveLength(1);
  });

  it('gives the same externalKey on a second run', async () => {
    const first = await collect(fixture('blog.rss.xml'));
    const second = await collect(fixture('blog.rss.xml'));
    expect(second.signals.map((s) => s.externalKey)).toEqual(
      first.signals.map((s) => s.externalKey),
    );
  });

  it('fails the run on an HTTP error', async () => {
    await expect(
      runSource(rssSource, {
        config: { url: 'https://feeds.example.net/missing.xml' },
        since,
        until,
        fetch: stubFetch([]).fetch,
        sleep: noSleep,
      }),
    ).rejects.toThrow(/Feed responded 404/);
  });

  it('rejects a non-http feed URL', async () => {
    await expect(collect('', { url: 'file:///etc/passwd' })).rejects.toThrow(/Invalid config/);
  });
});

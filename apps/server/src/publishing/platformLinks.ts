import type { Platform } from '@social-autopilot/core';

/**
 * The platforms' own addresses: the domains a permalink may be on, and the page to post from
 * where the platform's documentation names one. No third-party link is ever offered.
 */

/** A permalink must be on one of these domains or a subdomain of it. */
export const PERMALINK_DOMAINS: Record<Platform, readonly string[]> = {
  instagram: ['instagram.com'],
  facebook: ['facebook.com', 'fb.watch'],
  x: ['x.com', 'twitter.com'],
  youtube: ['youtube.com', 'youtu.be'],
  linkedin: ['linkedin.com'],
  tiktok: ['tiktok.com'],
};

export type PermalinkCheck = { ok: true; url: string } | { ok: false; reason: string };

/**
 * Accepts an https address on the platform's own domain (or a subdomain), with no user name,
 * password or port. Returns the address normalised by the URL parser.
 */
export function checkPermalink(platform: Platform, raw: string): PermalinkCheck {
  const value = raw.trim();
  if (value.length > 2048) return { ok: false, reason: 'the link is too long' };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: 'not a web address' };
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'the link must start with https://' };
  if (url.username || url.password) return { ok: false, reason: 'the link must not carry a login' };
  if (url.port) return { ok: false, reason: 'the link must not name a port' };
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const domains = PERMALINK_DOMAINS[platform];
  if (!domains.some((d) => host === d || host.endsWith(`.${d}`))) {
    return {
      ok: false,
      reason: `a ${platform} link must be on ${domains.join(' or ')}, not ${host}`,
    };
  }
  return { ok: true, url: url.toString() };
}

/**
 * "Open in <platform>" (issue #46): the one page per platform the kit opens in a new tab. Only
 * X documents an address that carries the text; every other page opens empty, so the kit
 * copies the text to the clipboard first and the files are downloaded. No address prefills
 * media, and nothing here posts: the person does, on the platform's own page.
 *
 * Each address was checked on 2026-12-23 against the page in `source`:
 * - x: the post Web Intent, `https://x.com/intent/tweet?text=` (docs.x.com, "Web Intent").
 * - instagram, facebook: Meta Business Suite. No composer address is documented; Meta's own
 *   Business Suite page links to https://business.facebook.com/ (its "Get started" buttons
 *   open business.facebook.com/latest), where "Create post" and "Create reel" start.
 * - youtube: YouTube Studio, where "Create > Upload videos" starts (support.google.com/youtube
 *   answer 57407). No documented address prefills anything.
 * - linkedin: the feed, where "Start a post" is (LinkedIn Help a1347212: "Click Start a post at
 *   the top of your LinkedIn homepage"). The Share plugin takes a URL only, not text.
 * - tiktok: TikTok Studio on the web, https://www.tiktok.com/tiktokstudio, as TikTok's newsroom
 *   names it (2024-05-24, "Helping creators bring creativity to life with TikTok Studio":
 *   "visiting www.tiktok.com/tiktokstudio on a desktop web browser"). No TikTok page we could
 *   read names the Studio's upload address, so the Studio's home is opened, not a guessed path.
 */
export interface PlatformPage {
  label: string;
  url: string;
  source: string;
  /** Whether `url` takes the text (`?text=`). */
  prefillsText: boolean;
  /** Said next to the button: where to go from there. */
  note: string | null;
}

export const PLATFORM_PAGES: Record<Platform, PlatformPage> = {
  x: {
    label: 'Open in X',
    url: 'https://x.com/intent/tweet',
    source: 'https://docs.x.com/x-for-websites/post-button/guides/web-intent',
    prefillsText: true,
    note: null,
  },
  instagram: {
    label: 'Open in Instagram (Meta Business Suite)',
    url: 'https://business.facebook.com/',
    source: 'https://www.facebook.com/business/tools/meta-business-suite',
    prefillsText: false,
    note: 'In Business Suite: Create post, or Create reel for a video. Paste the text and add the files.',
  },
  facebook: {
    label: 'Open in Facebook (Meta Business Suite)',
    url: 'https://business.facebook.com/',
    source: 'https://www.facebook.com/business/tools/meta-business-suite',
    prefillsText: false,
    note: 'In Business Suite: Create post, or Create reel for a video. Paste the text and add the files.',
  },
  youtube: {
    label: 'Open in YouTube Studio',
    url: 'https://studio.youtube.com/',
    source: 'https://support.google.com/youtube/answer/57407',
    prefillsText: false,
    note: 'In YouTube Studio: Create, then Upload videos. Paste the title, description and tags.',
  },
  linkedin: {
    label: 'Open in LinkedIn',
    url: 'https://www.linkedin.com/feed/',
    source: 'https://www.linkedin.com/help/linkedin/answer/a1347212',
    prefillsText: false,
    note: 'On the feed: Start a post (or post from the company page you manage). Paste the text and add the files.',
  },
  tiktok: {
    label: 'Open in TikTok Studio',
    url: 'https://www.tiktok.com/tiktokstudio',
    source:
      'https://newsroom.tiktok.com/helping-creators-bring-creativity-to-life-with-tiktok-studio?lang=en',
    prefillsText: false,
    note: 'In TikTok Studio: Upload, add the video, then paste the caption.',
  },
};

/**
 * The longest X intent address the kit builds. Browsers and servers commonly refuse addresses
 * past about 2,000 characters; longer text (a long post in another script, say) is not cut:
 * the page opens empty and the text is on the clipboard.
 */
export const X_INTENT_MAX_URL = 2000;

export interface OpenLink {
  label: string;
  url: string;
  source: string;
  prefilled: boolean;
  note: string | null;
}

/** The kit's "Open in <platform>" address; X carries `text` when it fits. */
export function openLink(platform: Platform, text: string): OpenLink {
  const page = PLATFORM_PAGES[platform];
  if (page.prefillsText && text.trim() !== '') {
    const url = `${page.url}?text=${encodeURIComponent(text)}`;
    if (url.length <= X_INTENT_MAX_URL) {
      return { label: page.label, url, source: page.source, prefilled: true, note: page.note };
    }
  }
  return {
    label: page.label,
    url: page.url,
    source: page.source,
    prefilled: false,
    note: page.note,
  };
}

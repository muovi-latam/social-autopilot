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

export interface ComposeLink {
  label: string;
  url: string;
  /** The documentation page that names this address. */
  source: string;
}

/**
 * The platform's own page to post from, checked against its documentation on 2026-12-23:
 * - X: the post Web Intent, `https://x.com/intent/tweet?text=` (docs.x.com, "Post Web Intent"),
 *   prefilled with the text (the first post of a thread).
 * - YouTube: YouTube Studio, where "Create > Upload videos" starts (support.google.com/youtube
 *   answer 57407). No documented address prefills anything.
 * - Instagram, Facebook, LinkedIn and TikTok document no web address that opens their composer
 *   for a Page or company account, so none is offered: post from the app.
 */
export function composeLink(platform: Platform, text: string): ComposeLink | null {
  if (platform === 'x') {
    return {
      label: 'Open X with the text filled in',
      url: `https://x.com/intent/tweet?text=${encodeURIComponent(text)}`,
      source: 'https://docs.x.com/x-for-websites/post-button/guides/web-intent',
    };
  }
  if (platform === 'youtube') {
    return {
      label: 'Open YouTube Studio (Create, then Upload videos)',
      url: 'https://studio.youtube.com/',
      source: 'https://support.google.com/youtube/answer/57407',
    };
  }
  return null;
}

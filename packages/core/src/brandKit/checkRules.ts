import type { BrandRules, BrandRulesInput, DisclosureCondition } from './schemas.js';
import { brandRulesSchema } from './schemas.js';

export type ViolationKind =
  | 'banned_word'
  | 'banned_claim'
  | 'never_mention'
  | 'off_limits_topic'
  | 'missing_disclosure'
  | 'contact_data';

export interface RuleViolation {
  kind: ViolationKind;
  /** Which rule fired: the word, the claim id, the disclosure condition, or phone/email/url. */
  rule: string;
  message: string;
  /** The text that matched, when there is one (absent for a missing disclosure). */
  match?: string;
  /** Offset of `match` in the checked text. */
  index?: number;
}

export interface CheckContext {
  /** Conditions that apply to this post, e.g. `ai_image` when its picture was generated. */
  conditions?: readonly DisclosureCondition[];
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Matches `term` as a whole word or phrase, case-insensitively, in any alphabet. */
const wholeTermRegExp = (term: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(term.trim())}(?![\\p{L}\\p{N}])`, 'giu');

// The quantifiers are bounded and EMAIL starts only at the beginning of a run: unbounded,
// both patterns retried a scan to the end of the text from every position, which made long
// text without spaces quadratic (about 10 s at 63,000 characters).
const EMAIL =
  /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]{1,64}@(?:[\p{L}\p{N}-]{1,63}\.){1,8}[\p{L}]{2,24}/giu;
const URL_WITH_SCHEME = /\b(?:https?:\/\/|www\.)[^\s<>"')]+/giu;
const COMMON_TLDS = 'com|net|org|io|co|app|dev|info|biz|me|ar|br|cl|mx|uy|es|uk|au|us|ca|de|fr|it';
const BARE_DOMAIN = new RegExp(
  `(?<![\\p{L}\\p{N}@.-])(?:[\\p{L}\\p{N}-]+\\.)+(?:${COMMON_TLDS})(?![\\p{L}\\p{N}-])(?:/[^\\s<>"')]*)?`,
  'giu',
);
const PHONE_CANDIDATE = /\+?\(?\d[\d\s().-]{5,30}\d/g;
const YEAR_RANGE = /^(19|20)\d{2}\s*[-–]\s*(19|20)\d{2}$/;

const hostOf = (value: string): string => {
  const withoutScheme = value.replace(/^https?:\/\//i, '').replace(/^www\./i, '');
  return (withoutScheme.split(/[/?#:]/)[0] ?? '').toLowerCase();
};

const isAllowedHost = (host: string, allowed: readonly string[]) =>
  allowed.some((domain) => host === domain || host.endsWith(`.${domain}`));

/** Blanks out ranges already claimed by another detector, keeping offsets intact. */
const mask = (text: string, regExp: RegExp) =>
  text.replace(regExp, (found) => ' '.repeat(found.length));

function* matchesOf(text: string, regExp: RegExp) {
  for (const found of text.matchAll(regExp)) {
    yield { match: found[0], index: found.index };
  }
}

function checkContactData(text: string, rules: BrandRules): RuleViolation[] {
  const { contact_data: policy } = rules;
  const violations: RuleViolation[] = [];

  for (const { match, index } of matchesOf(text, EMAIL)) {
    const host = (match.split('@')[1] ?? '').toLowerCase();
    const allowed =
      policy.email === 'allow' ||
      (policy.email === 'allowlist' && isAllowedHost(host, policy.allowed_domains));
    if (!allowed) {
      violations.push({
        kind: 'contact_data',
        rule: 'email',
        message: 'e-mail address not allowed',
        match,
        index,
      });
    }
  }

  const withoutEmails = mask(text, EMAIL);
  const urlMatches = [...matchesOf(withoutEmails, URL_WITH_SCHEME)];
  urlMatches.push(...matchesOf(mask(withoutEmails, URL_WITH_SCHEME), BARE_DOMAIN));
  for (const { match, index } of urlMatches) {
    const allowed =
      policy.url === 'allow' ||
      (policy.url === 'allowlist' && isAllowedHost(hostOf(match), policy.allowed_domains));
    if (!allowed) {
      violations.push({
        kind: 'contact_data',
        rule: 'url',
        message: 'link not allowed',
        match,
        index,
      });
    }
  }

  if (policy.phone === 'forbid') {
    const withoutLinks = mask(mask(withoutEmails, URL_WITH_SCHEME), BARE_DOMAIN);
    for (const { match, index } of matchesOf(withoutLinks, PHONE_CANDIDATE)) {
      const digits = match.replace(/\D/g, '').length;
      if (digits >= 8 && digits <= 15 && !YEAR_RANGE.test(match.trim())) {
        violations.push({
          kind: 'contact_data',
          rule: 'phone',
          message: 'phone number not allowed',
          match,
          index,
        });
      }
    }
  }

  return violations;
}

/**
 * Checks a post's text against a brand's rules and returns every violation found,
 * sorted by position. An empty array means the text passed. The check is
 * deterministic and does not call any model: it is the floor, not the whole review.
 */
export function checkRules(
  text: string,
  rulesInput: BrandRules | BrandRulesInput,
  context: CheckContext = {},
): RuleViolation[] {
  const rules = brandRulesSchema.parse(rulesInput);
  const violations: RuleViolation[] = [];

  for (const word of rules.banned_words) {
    for (const { match, index } of matchesOf(text, wholeTermRegExp(word))) {
      violations.push({
        kind: 'banned_word',
        rule: word,
        message: `banned word "${word}"`,
        match,
        index,
      });
    }
  }

  for (const claim of rules.banned_claims) {
    const flags = claim.flags.includes('g') ? claim.flags : `${claim.flags}g`;
    for (const { match, index } of matchesOf(text, new RegExp(claim.pattern, flags))) {
      violations.push({
        kind: 'banned_claim',
        rule: claim.id,
        message: claim.message,
        match,
        index,
      });
    }
  }

  for (const name of rules.never_mention) {
    for (const { match, index } of matchesOf(text, wholeTermRegExp(name))) {
      violations.push({
        kind: 'never_mention',
        rule: name,
        message: `must never mention "${name}"`,
        match,
        index,
      });
    }
  }

  for (const { topic, keywords } of rules.off_limits_topics) {
    for (const keyword of keywords) {
      for (const { match, index } of matchesOf(text, wholeTermRegExp(keyword))) {
        violations.push({
          kind: 'off_limits_topic',
          rule: topic,
          message: `off-limits topic "${topic}"`,
          match,
          index,
        });
      }
    }
  }

  const conditions = new Set(context.conditions ?? []);
  const lowerText = text.toLocaleLowerCase();
  for (const disclosure of rules.required_disclosures) {
    if (
      conditions.has(disclosure.when) &&
      !lowerText.includes(disclosure.text.toLocaleLowerCase())
    ) {
      violations.push({
        kind: 'missing_disclosure',
        rule: disclosure.when,
        message: `missing required disclosure "${disclosure.text}"`,
      });
    }
  }

  violations.push(...checkContactData(text, rules));

  return violations.sort((a, b) => (a.index ?? Infinity) - (b.index ?? Infinity));
}

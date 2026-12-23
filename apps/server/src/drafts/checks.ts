import type {
  BrandKit,
  DisclosureCondition,
  DraftCheck,
  Platform,
  PostContent,
  PostFormat,
  Signal,
} from '@social-autopilot/core';
import { checkRules } from '@social-autopilot/core';
import type { NumericLimit, PlatformLimits } from './platformLimits.js';
import { THREAD_SEPARATOR } from './writePost.js';
import {
  HASHTAG_RE,
  MENTION_RE,
  carouselLimit,
  measure,
  textFormatKey,
  textLimits,
  titleLimit,
} from './platformLimits.js';

/**
 * The deterministic checks run on every draft right after it is written (the cheap part of
 * issue #10). No model is called. Every problem is reported, none is fixed: a person sees the
 * draft as written, with its flags.
 */

/**
 * Carousel copy guidance from skills/instagram-carousel: a slide headline of 3 to 7 words,
 * at most 25 words under it. Guidance, not a platform limit: a longer slide is a warning.
 */
export const SLIDE_HEADLINE_MAX_WORDS = 7;
export const SLIDE_BODY_MAX_WORDS = 25;

export interface CheckDraftInput {
  platform: Platform;
  format: PostFormat;
  content: PostContent;
  kit: BrandKit;
  limits: PlatformLimits;
  /** The signals the topic cites: every figure and quote must come from them. */
  signals: readonly Signal[];
}

/** One piece of text in a draft and where it sits. */
interface Field {
  where: string;
  text: string;
}

/** The text parts of a draft that get the brand, placeholder and fact checks. */
export function draftFields(content: PostContent): Field[] {
  const fields: Field[] = [];
  if (content.title) fields.push({ where: 'title', text: content.title });
  if (content.thread && content.thread.length > 0) {
    content.thread.forEach((text, i) => fields.push({ where: `post ${i + 1}`, text }));
  } else {
    fields.push({ where: 'text', text: content.text });
  }
  (content.slides ?? []).forEach((slide, i) => {
    fields.push({ where: `slide ${i + 1} headline`, text: slide.headline });
    if (slide.body) fields.push({ where: `slide ${i + 1} body`, text: slide.body });
  });
  if (content.firstComment) fields.push({ where: 'first comment', text: content.firstComment });
  for (const slot of content.mediaPlan?.slots ?? []) {
    if (slot.alt) fields.push({ where: `${slot.slot} alt text`, text: slot.alt });
  }
  return fields;
}

/** The disclosure conditions a draft's media plan sets: generated media must be labelled. */
export function disclosureConditions(
  format: PostFormat,
  content: PostContent,
): DisclosureCondition[] {
  // A generated picture, or a library item that was itself AI-generated.
  const generates = (content.mediaPlan?.slots ?? []).some(
    (slot) => slot.source === 'generate' || slot.resolved?.source === 'ai_generated',
  );
  if (!generates) return [];
  return [format === 'video' ? 'ai_video' : 'ai_image'];
}

/** The brand kit's AI-media disclosure texts (`ai_image`, `ai_video`). */
export function aiDisclosureTexts(kit: BrandKit): string[] {
  return kit.rules.required_disclosures
    .filter((d) => d.when === 'ai_image' || d.when === 'ai_video')
    .map((d) => d.text.trim())
    .filter(Boolean);
}

/** Lower case, every run of punctuation and spaces as one space: "Image generated with AI." ≈ "image generated with ai". */
const loose = (value: string) =>
  ` ${value
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()} `;

/** Close variants of an AI-media claim that are not the kit's own words. */
const AI_MEDIA_CLAIM = [
  /\b(?:image|picture|photo|visual|graphic|illustration|video|clip)s?\s+(?:was\s+|were\s+|is\s+|are\s+)?(?:generated|created|made)\s+(?:with|by|using)\s+(?:an?\s+)?(?:ai|artificial intelligence)\b/iu,
  /\bai[- ](?:generated|created|made)\s+(?:image|picture|photo|visual|graphic|illustration|video|clip)s?\b/iu,
];

/** The first AI-media disclosure (the kit's text or a close variant) in a piece of text. */
export function findAiDisclosure(text: string, kit: BrandKit): string | null {
  const haystack = loose(text);
  const own = aiDisclosureTexts(kit).find((d) => haystack.includes(loose(d)));
  if (own) return own;
  for (const pattern of AI_MEDIA_CLAIM) {
    const match = pattern.exec(text);
    if (match) return match[0];
  }
  return null;
}

/**
 * The reverse of `missing_disclosure`: the text says a picture was made with AI while no slot
 * of the version is (no `generate` slot, no library item that was itself AI-generated). A
 * false claim, so a warning a redraft fixes; it does not block approval on its own, because a
 * superfluous label misleads no one into trusting a fake picture (the label the law and the
 * platforms ask for is the other way round).
 */
function unneededDisclosureChecks(input: CheckDraftInput, fields: Field[]): DraftCheck[] {
  if (disclosureConditions(input.format, input.content).length > 0) return [];
  for (const field of fields) {
    if (field.where.endsWith('alt text')) continue;
    const match = findAiDisclosure(field.text, input.kit);
    if (!match) continue;
    return [
      {
        code: 'unneeded_disclosure',
        severity: 'warning',
        where: field.where,
        message:
          'says a picture was made with AI, but no picture of this post is AI-generated: remove the AI label',
        match,
        hardLimit: false,
      },
    ];
  }
  return [];
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Removes the kit's AI disclosure where it stands as its own sentence or line, word for word
 * (case, a final period and surrounding spaces aside). A variant, or the words inside a longer
 * sentence, are left for a person: the `unneeded_disclosure` check flags them.
 */
export function stripAiDisclosure(text: string, kit: BrandKit): string {
  let out = text;
  for (const disclosure of aiDisclosureTexts(kit)) {
    const body = escapeRegExp(disclosure.replace(/[.!]+$/u, ''));
    // On its own line, or as the last sentence of a line after a sentence end.
    out = out
      .replace(new RegExp(`^[ \\t]*${body}[.!]?[ \\t]*(?:\\r?\\n|$)`, 'gimu'), '')
      .replace(new RegExp(`([.!?])[ \\t]+${body}[.!]?[ \\t]*$`, 'gimu'), '$1');
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

/** The content with the kit's AI disclosure taken out of its text (every post of a thread). */
export function withoutAiDisclosure(content: PostContent, kit: BrandKit): PostContent {
  if (content.thread && content.thread.length > 1) {
    const thread = content.thread.map((part) => stripAiDisclosure(part, kit));
    return { ...content, thread, text: thread.join(THREAD_SEPARATOR) };
  }
  return { ...content, text: stripAiDisclosure(content.text, kit) };
}

const words = (text: string) => text.trim().split(/\s+/u).filter(Boolean).length;

function limitCheck(
  code: DraftCheck['code'],
  where: string,
  value: number,
  limit: NumericLimit | null,
  what: string,
): DraftCheck[] {
  if (!limit || value <= limit.value) return [];
  return [
    {
      code,
      severity: limit.verified ? 'error' : 'warning',
      where,
      message:
        `${value} ${what}, over the limit of ${limit.value}` +
        (limit.verified ? '' : ' (unverified limit, see skills/_lib/platforms.json)'),
      hardLimit: limit.verified,
    },
  ];
}

function platformChecks(input: CheckDraftInput): DraftCheck[] {
  const { platform, format, content, limits } = input;
  const checks: DraftCheck[] = [];
  const thread = platform === 'x' && (content.thread?.length ?? 0) > 1;
  const text = textLimits(limits, platform, textFormatKey(platform, format, thread));

  const parts: Field[] = thread
    ? (content.thread ?? []).map((t, i) => ({ where: `post ${i + 1}`, text: t }))
    : [{ where: 'text', text: content.text }];
  for (const part of parts) {
    const { length, unit } = measure(part.text, platform, limits);
    checks.push(...limitCheck('length', part.where, length, text.maxChars, unit));
  }
  if (content.title !== undefined) {
    const { length, unit } = measure(content.title, platform, limits);
    checks.push(...limitCheck('length', 'title', length, titleLimit(limits, platform), unit));
  }

  const hashtags = content.text.match(HASHTAG_RE) ?? [];
  const overHard = limitCheck('hashtags', 'text', hashtags.length, text.maxHashtags, 'hashtags');
  checks.push(...overHard);
  if (overHard.length === 0) {
    checks.push(
      ...limitCheck('hashtags', 'text', hashtags.length, text.hashtagCapAnnounced, 'hashtags'),
    );
  }
  const mentions = content.text.match(MENTION_RE) ?? [];
  checks.push(...limitCheck('mentions', 'text', mentions.length, text.maxMentions, 'mentions'));

  if (format === 'carousel') {
    const slides = content.slides?.length ?? 0;
    checks.push(
      ...limitCheck('slides', 'slides', slides, carouselLimit(limits, platform), 'slides'),
    );
  }
  return checks;
}

function templateChecks(input: CheckDraftInput): DraftCheck[] {
  const { platform, format, content, kit } = input;
  const templateId = content.mediaPlan?.templateId ?? null;
  if (templateId === null) return [];
  const template = kit.templates.find((t) => t.id === templateId);
  const problem = (message: string): DraftCheck => ({
    code: 'template',
    severity: 'error',
    where: 'media',
    message,
    hardLimit: true,
  });
  if (!template) return [problem(`template "${templateId}" is not in the brand kit`)];
  const checks: DraftCheck[] = [];
  const expected = format === 'text' ? 'image' : format;
  if (template.format !== expected) {
    checks.push(
      problem(`template "${templateId}" is a ${template.format} template, not ${expected}`),
    );
  }
  if (!template.sizes[platform]) {
    checks.push(problem(`template "${templateId}" has no size for ${platform}`));
  }
  if (format === 'carousel' && template.slides) {
    const slides = content.slides?.length ?? 0;
    if (slides < template.slides.min || slides > template.slides.max) {
      checks.push({
        code: 'slides',
        severity: 'error',
        where: 'slides',
        message: `${slides} slides; template "${templateId}" takes ${template.slides.min} to ${template.slides.max}`,
        hardLimit: true,
      });
    }
  }
  return checks;
}

function slideChecks(content: PostContent): DraftCheck[] {
  const checks: DraftCheck[] = [];
  (content.slides ?? []).forEach((slide, i) => {
    const headline = words(slide.headline);
    if (headline > SLIDE_HEADLINE_MAX_WORDS) {
      checks.push({
        code: 'slide_text',
        severity: 'warning',
        where: `slide ${i + 1} headline`,
        message: `${headline} words; a slide headline reads best at ${SLIDE_HEADLINE_MAX_WORDS} or fewer`,
        hardLimit: false,
      });
    }
    const body = words(slide.body);
    if (body > SLIDE_BODY_MAX_WORDS) {
      checks.push({
        code: 'slide_text',
        severity: 'warning',
        where: `slide ${i + 1} body`,
        message: `${body} words; split it, a slide holds at most ${SLIDE_BODY_MAX_WORDS}`,
        hardLimit: false,
      });
    }
  });
  return checks;
}

function brandChecks(input: CheckDraftInput, fields: Field[]): DraftCheck[] {
  const checks: DraftCheck[] = [];
  for (const field of fields) {
    for (const v of checkRules(field.text, input.kit.rules)) {
      checks.push({
        code: 'brand_rule',
        severity: 'error',
        where: field.where,
        message: v.message,
        ...(v.match !== undefined ? { match: v.match } : {}),
        hardLimit: false,
      });
    }
  }
  // A banned word or a never-mention name run together inside a hashtag (#cheapestplumber,
  // #GlobexPipes), which the whole-word match cannot see; lint_post.py does the same for names.
  const squash = (value: string) => value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const found = new Set(
    checks.filter((c) => c.match !== undefined).map((c) => squash(c.match ?? '')),
  );
  const terms = [...input.kit.rules.banned_words, ...input.kit.rules.never_mention].filter(
    (t) => squash(t).length >= 4,
  );
  for (const tag of new Set(input.content.text.match(HASHTAG_RE) ?? [])) {
    const squashed = squash(tag);
    if (found.has(squashed)) continue;
    const term = terms.find((t) => squashed.includes(squash(t)));
    if (!term) continue;
    checks.push({
      code: 'brand_rule',
      severity: 'error',
      where: 'hashtags',
      message: `hashtag contains "${term}" (banned_words or never_mention)`,
      match: tag,
      hardLimit: false,
    });
  }
  // The disclosure belongs in the text that is posted, once.
  const conditions = disclosureConditions(input.format, input.content);
  if (conditions.length > 0) {
    for (const v of checkRules(input.content.text, input.kit.rules, { conditions })) {
      if (v.kind !== 'missing_disclosure') continue;
      checks.push({
        code: 'missing_disclosure',
        severity: 'error',
        where: 'text',
        message: `${v.message}: the media plan generates media with AI`,
        hardLimit: false,
      });
    }
  }
  return checks;
}

const PLACEHOLDER = /\{\{[^}]*\}\}/g;

function placeholderChecks(fields: Field[]): DraftCheck[] {
  return fields.flatMap((field) =>
    (field.text.match(PLACEHOLDER) ?? []).map((match): DraftCheck => ({
      code: 'placeholder',
      severity: 'error',
      where: field.where,
      message: 'unresolved placeholder: find the real fact or cut the sentence',
      match,
      hardLimit: false,
    })),
  );
}

// --- Facts -------------------------------------------------------------------------

const NUMBER = /\d+(?:[.,]\d+)*/gu;
const LINK = /\b(?:https?:\/\/|www\.)\S+|\b(?:[\p{L}\p{N}-]+\.)+[\p{L}]{2,}\/\S*/giu;
const CURRENCY_BEFORE = /(?:[$€£¥]|US\$|AR\$|USD|EUR|ARS)\s?$/iu;
const UNIT_AFTER =
  /^\s?(?:%|percent|por ciento|k\b|m\b|min(?:ute)?s?\b|h(?:ou)?rs?\b|hours?\b|days?\b|weeks?\b|months?\b|years?\b|minutos?\b|horas?\b|d[ií]as?\b|semanas?\b|mes(?:es)?\b|años?\b|usd\b|eur\b|ars\b|pesos?\b|dollars?\b|d[oó]lares\b)/iu;

/**
 * A number in canonical form: thousands separators removed, the decimal separator a dot, so
 * "1,200", "1.200" and "1200" match, and "1,5" matches "1.5".
 */
export function canonicalNumber(raw: string): string {
  const withoutThousands = raw.replace(/[.,](?=\d{3}(?:\D|$))/g, '');
  return withoutThousands.replace(',', '.');
}

/** Every number in a text, canonical, with no filtering: the facts a signal offers. */
export function numbersIn(text: string): Set<string> {
  return new Set([...text.matchAll(NUMBER)].map((m) => canonicalNumber(m[0])));
}

/**
 * The figures in a draft that state a fact: prices, percentages, counts, durations, dates.
 * A small bare number (ten or less, with no currency, percent or time unit) is left out: it is
 * usually a list count ("3 signs") or a slide number, not a claim. Links, hashtags and
 * mentions are left out.
 */
export function figuresIn(text: string): { raw: string; key: string }[] {
  const masked = [LINK, HASHTAG_RE, MENTION_RE].reduce(
    (current, pattern) => current.replace(pattern, (found) => ' '.repeat(found.length)),
    text,
  );
  const figures: { raw: string; key: string }[] = [];
  for (const match of masked.matchAll(NUMBER)) {
    const index = match.index;
    const raw = match[0];
    const before = masked.slice(Math.max(0, index - 4), index);
    const after = masked.slice(index + raw.length, index + raw.length + 14);
    // "2/8": a slide or part number.
    if (/^\/\d/.test(after) || /\d\/$/.test(before)) continue;
    const key = canonicalNumber(raw);
    const hasUnit = CURRENCY_BEFORE.test(before) || UNIT_AFTER.test(after);
    if (!hasUnit && /^\d+$/.test(key) && Number(key) <= 10) continue;
    const prefix = CURRENCY_BEFORE.exec(before)?.[0] ?? '';
    const suffix = /^\s?%/.exec(after)?.[0] ?? '';
    figures.push({ raw: `${prefix}${raw}${suffix}`.trim(), key });
  }
  return figures;
}

/** All the text a signal carries: its summary and the strings of its payload. */
export function signalText(signal: Signal): string {
  const strings: string[] = [signal.summary];
  const walk = (value: unknown, depth: number) => {
    if (depth > 3) return;
    if (typeof value === 'string') strings.push(value);
    else if (typeof value === 'number') strings.push(String(value));
    else if (Array.isArray(value)) value.forEach((v) => walk(v, depth + 1));
    else if (value && typeof value === 'object') {
      Object.values(value).forEach((v) => walk(v, depth + 1));
    }
  };
  walk(signal.payload, 0);
  return strings.join('\n');
}

const QUOTE = /[“«„"]([^”»“"]{3,400})[”»"]/gu;
const squash = (text: string) =>
  text
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

function factChecks(fields: Field[], signals: readonly Signal[]): DraftCheck[] {
  const source = signals.map(signalText).join('\n');
  const known = numbersIn(source);
  const sourceWords = squash(source);
  const checks: DraftCheck[] = [];
  for (const field of fields) {
    const seen = new Set<string>();
    for (const figure of figuresIn(field.text)) {
      if (known.has(figure.key) || seen.has(figure.key)) continue;
      seen.add(figure.key);
      checks.push({
        code: 'check_figure',
        severity: 'warning',
        where: field.where,
        message: 'check figure: not found in the signals this topic cites',
        match: figure.raw,
        hardLimit: false,
      });
    }
    for (const match of field.text.matchAll(QUOTE)) {
      const quoted = match[1] ?? '';
      if (words(quoted) < 4) continue;
      if (sourceWords.includes(squash(quoted))) continue;
      checks.push({
        code: 'check_quote',
        severity: 'warning',
        where: field.where,
        message: 'check quote: not found in the signals this topic cites; never invent quotes',
        match: match[0],
        hardLimit: false,
      });
    }
  }
  return checks;
}

/** Every check on one draft, errors first. */
export function checkDraft(input: CheckDraftInput): DraftCheck[] {
  const fields = draftFields(input.content);
  const checks = [
    ...platformChecks(input),
    ...templateChecks(input),
    ...slideChecks(input.content),
    ...brandChecks(input, fields),
    ...unneededDisclosureChecks(input, fields),
    ...placeholderChecks(fields),
    ...factChecks(fields, input.signals),
  ];
  return checks.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1));
}

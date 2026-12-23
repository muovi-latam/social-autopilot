import type {
  Audience,
  BrandKit,
  Platform,
  PostContent,
  PostFormat,
  QualityCheck,
} from '@social-autopilot/core';
import { scoreHook } from './hookscore.js';
import type { Lexicons } from './lexicons.js';
import { loadLexicons } from './lexicons.js';
import type { PlatformLimits } from './platformLimits.js';
import { HASHTAG_RE, textFormatKey, textLimits } from './platformLimits.js';

/**
 * The deterministic quality checks of a version (issue #10), run with the drafting checks when
 * a version is written. No model is called and nothing here blocks approval: the checks guide a
 * person and feed the quality score (core `qualityScore`). The rules come from the skill pack:
 * the hook score of hookscore.py (ported in hookscore.ts), the stock phrasing of slop.json (as
 * humanize.py reads it) and the visible window and link rules of platforms.json (as
 * lint_post.py reads them). Thresholds that are this module's own are named below.
 */

export interface QualityInput {
  platform: Platform;
  format: PostFormat;
  content: PostContent;
  kit: BrandKit;
  limits: PlatformLimits;
  /** The topic's audience: its language picks the word lists, its `cta` asks for a CTA. */
  audience: Audience | null;
  /** Injected in tests; skills/_lib by default. */
  lexicons?: Lexicons;
}

/** Readability thresholds in words per sentence, per language (`other`: any other language). */
export const READABILITY = {
  en: { sentence: 25, average: 20 },
  es: { sentence: 30, average: 25 },
  other: { sentence: 30, average: 25 },
} as const;

/** A hook under this score is weak (a warning); hookscore.py calls 70 and up strong. */
export const WEAK_HOOK = 50;

/**
 * Calls to action by kind, in English and Spanish (rioplatense and neutral), accents optional.
 * Two kinds in one post is noted; three or more is a warning: a post asks for one thing.
 */
export const CTA_KINDS: Record<string, string[]> = {
  comment: [
    'comment',
    'tell us',
    'let us know',
    'comenta',
    'contanos',
    'cuentanos',
    'deja tu comentario',
  ],
  save: ['save this', 'save it', 'bookmark', 'guarda', 'guardalo', 'guardate'],
  share: [
    'share',
    'send this to',
    'tag a',
    'tag someone',
    'comparti',
    'comparte',
    'mandaselo',
    'etiqueta',
  ],
  follow: ['follow', 'seguinos', 'siguenos', 'segui'],
  contact: [
    'dm us',
    'message us',
    'call us',
    'write to us',
    'get in touch',
    'escribinos',
    'escribenos',
    'llamanos',
    'mandanos',
    'contactanos',
  ],
  book: [
    'book',
    'order',
    'get a quote',
    'request a quote',
    'reserva',
    'pedi',
    'pide',
    'cotiza',
    'pedinos',
  ],
  visit: [
    'link in bio',
    'click',
    'visit',
    'learn more',
    'read more',
    'sign up',
    'subscribe',
    'link en la bio',
    'visita',
    'entra',
    'suscribite',
    'registrate',
  ],
};

const fold = (text: string) =>
  text
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Mn}/gu, '');

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const CTA_PATTERNS = Object.entries(CTA_KINDS).map(([kind, terms]) => ({
  kind,
  pattern: new RegExp(
    `(?<![\\p{L}\\p{N}_])(?:${terms.map((t) => escape(fold(t)).replace(/ /g, '\\s+')).join('|')})(?![\\p{L}\\p{N}_])`,
    'u',
  ),
}));

const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"')]+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s<>"')]*/iu;
const FIGURE_RE = /(?:[$€£]\s?)?\d+(?:[.,]\d+)*\s?%?/gu;

/** The language subtag of the audience (`es-AR` → `es`), `en` without one, as brandkit.py does. */
export const languageOf = (audience: Audience | null) =>
  (audience?.language ?? 'en').split('-')[0]?.toLowerCase() ?? 'en';

/** The hook of a post: the cover slide, the first beat on screen, or the first line. */
export function hookOf(format: PostFormat, content: PostContent): { where: string; text: string } {
  const cover = content.slides?.[0]?.headline.trim();
  if (format === 'carousel' && cover) return { where: 'slide 1 headline', text: cover };
  const beat = content.script?.[0];
  if (format === 'video' && beat) {
    return beat.onScreen?.trim()
      ? { where: 'beat 1 on screen', text: beat.onScreen.trim() }
      : { where: 'beat 1', text: beat.say.trim() };
  }
  const first = (content.thread?.[0] ?? content.text).split('\n').find((l) => l.trim() !== '');
  return { where: content.thread ? 'post 1 first line' : 'first line', text: (first ?? '').trim() };
}

/** The words of the post a reader reads: the text (or thread) and the slides, without hashtags. */
function bodyText(content: PostContent): string {
  const parts = [
    ...(content.thread && content.thread.length > 1 ? content.thread : [content.text]),
  ];
  for (const slide of content.slides ?? []) parts.push(`${slide.headline}. ${slide.body}`);
  for (const beat of content.script ?? []) parts.push(beat.say);
  return parts.join('\n').replace(new RegExp(HASHTAG_RE.source, 'gu'), ' ');
}

function hookCheck(input: QualityInput, lexicons: Lexicons): QualityCheck[] {
  const hook = hookOf(input.format, input.content);
  if (!hook.text) {
    return [
      {
        code: 'hook',
        severity: 'warning',
        where: hook.where,
        message: 'no hook: the first line is empty',
        score: 0,
      },
    ];
  }
  const scored = scoreHook(hook.text);
  const score = Math.round(scored.score);
  const formula = lexicons.hooks.find((h) => h.pattern.test(hook.text));
  const weakest = scored.checks[scored.weakest];
  const message =
    `hook ${score}/100 (${scored.verdict.toLowerCase()})` +
    (scored.verdict === 'STRONG'
      ? ''
      : `; weakest: ${scored.weakest.toLowerCase()}, ${weakest.detail}`) +
    (scored.flags.length > 0 ? `; ${scored.flags.join(' ')}` : '') +
    (formula ? `; formula: ${formula.name}` : '');
  return [
    {
      code: 'hook',
      severity: score < WEAK_HOOK || scored.flags.length > 0 ? 'warning' : 'info',
      where: hook.where,
      message,
      match: hook.text,
      score,
    },
  ];
}

function ideaChecks(input: QualityInput, body: string): QualityCheck[] {
  const folded = fold(body);
  const kinds = CTA_PATTERNS.filter((c) => c.pattern.test(folded)).map((c) => c.kind);
  const checks: QualityCheck[] = [];
  if (kinds.length >= 3) {
    checks.push({
      code: 'one_idea',
      severity: 'warning',
      where: 'text',
      message: `${kinds.length} different calls to action (${kinds.join(', ')}): ask for one thing`,
    });
  } else if (kinds.length === 2) {
    checks.push({
      code: 'one_idea',
      severity: 'info',
      where: 'text',
      message: `two calls to action (${kinds.join(', ')}); one is usually stronger`,
    });
  }
  const figures = new Set(
    (body.match(FIGURE_RE) ?? []).map((f) => f.trim()).filter((f) => /\d{2,}|[$€£%]/.test(f)),
  );
  if (figures.size > 3) {
    checks.push({
      code: 'one_idea',
      severity: 'info',
      where: 'text',
      message: `${figures.size} different figures: one idea per post reads better`,
    });
  }
  if (input.audience?.cta && kinds.length === 0) {
    checks.push({
      code: 'cta',
      severity: 'warning',
      where: 'text',
      message: `no call to action, and the "${input.audience.id}" audience expects one`,
    });
  }
  return checks;
}

function captionChecks(input: QualityInput): QualityCheck[] {
  const { platform, format, content, limits } = input;
  const checks: QualityCheck[] = [];
  const first = content.thread?.[0] ?? content.text;
  if (!first.trim()) {
    return [
      {
        code: 'caption_length',
        severity: 'warning',
        where: 'text',
        message: 'nothing to post: the text is empty',
      },
    ];
  }
  const formatKey = textFormatKey(platform, format, (content.thread?.length ?? 0) > 1);
  const visible = textLimits(limits, platform, formatKey).visibleChars;
  const firstLine = first.split('\n')[0]?.trim() ?? '';
  if (/^[#@]/.test(firstLine)) {
    checks.push({
      code: 'caption_length',
      severity: 'warning',
      where: 'first line',
      message: 'opens on a hashtag or a mention: the first line is the hook',
    });
  }
  if (visible && [...firstLine].length > visible.value) {
    checks.push({
      code: 'caption_length',
      severity: visible.verified ? 'warning' : 'info',
      where: 'first line',
      message:
        `${[...firstLine].length} chars; about ${visible.value} show before "more"` +
        (visible.verified ? '' : ' (unverified, see skills/_lib/platforms.json)'),
    });
  }
  return checks;
}

function slopChecks(input: QualityInput, body: string, lexicons: Lexicons): QualityCheck[] {
  const lang = languageOf(input.audience);
  const forLang = <T extends { lang: string }>(list: T[]) =>
    list.filter((e) => e.lang === 'any' || e.lang === lang);
  const checks: QualityCheck[] = [];
  const entries = [...forLang(lexicons.phrases), ...forLang(lexicons.words)].sort(
    (a, b) => b.find.length - a.find.length,
  );
  let rest = body;
  for (const entry of entries) {
    entry.pattern.lastIndex = 0;
    const found = rest.match(entry.pattern);
    if (!found) continue;
    rest = rest.replace(entry.pattern, (m) => ' '.repeat(m.length));
    checks.push({
      code: 'slop',
      severity: 'warning',
      where: 'text',
      message: entry.replace ? `stock phrasing: say "${entry.replace}"` : 'stock phrasing: cut it',
      match: found[0],
    });
  }
  for (const s of forLang(lexicons.structures)) {
    s.pattern.lastIndex = 0;
    const found = body.match(s.pattern);
    if (!found) continue;
    checks.push({
      code: 'slop',
      severity: 'info',
      where: 'text',
      message: `${s.name}: ${s.fix}`,
      match: found[0].trim(),
    });
  }
  return checks;
}

const SENTENCE_RE = /[^.!?\n…]+[.!?…]*/gu;

function readabilityChecks(input: QualityInput, body: string): QualityCheck[] {
  const lang = languageOf(input.audience);
  const limits =
    lang === 'en' ? READABILITY.en : lang === 'es' ? READABILITY.es : READABILITY.other;
  const severity = lang === 'en' || lang === 'es' ? ('warning' as const) : ('info' as const);
  const withoutLinks = body.replace(new RegExp(URL_RE.source, 'giu'), ' ');
  const sentences = (withoutLinks.match(SENTENCE_RE) ?? [])
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => ({ text: s, words: s.split(/\s+/u).filter((w) => /[\p{L}\p{N}]/u.test(w)).length }))
    .filter((s) => s.words > 0);
  const checks: QualityCheck[] = [];
  for (const s of sentences) {
    if (s.words > limits.sentence) {
      checks.push({
        code: 'readability',
        severity,
        where: 'text',
        message: `a ${s.words}-word sentence; split it (over ${limits.sentence} in ${lang})`,
        match: s.text.length > 80 ? `${s.text.slice(0, 77)}...` : s.text,
      });
    }
  }
  const counted = sentences.filter((s) => s.words > 2);
  if (counted.length >= 2) {
    const mean = counted.reduce((a, s) => a + s.words, 0) / counted.length;
    if (mean > limits.average) {
      checks.push({
        code: 'readability',
        severity: 'info',
        where: 'text',
        message: `sentences average ${mean.toFixed(0)} words; under ${limits.average} reads easier on a phone`,
      });
    }
    // humanize.py's "even sentence length" tell: four or more sentences of nearly equal length.
    if (counted.length >= 4 && mean > 0) {
      const cv =
        Math.sqrt(counted.reduce((a, s) => a + (s.words - mean) ** 2, 0) / counted.length) / mean;
      if (cv < 0.35) {
        checks.push({
          code: 'readability',
          severity: 'info',
          where: 'text',
          message: `even sentence length (variation ${cv.toFixed(2)}): split one sentence, leave another long`,
        });
      }
    }
  }
  return checks;
}

function hashtagChecks(input: QualityInput): QualityCheck[] {
  const { content } = input;
  const text = content.text;
  const tags = text.match(new RegExp(HASHTAG_RE.source, 'gu')) ?? [];
  const checks: QualityCheck[] = [];
  const seen = new Map<string, number>();
  for (const tag of tags) seen.set(fold(tag), (seen.get(fold(tag)) ?? 0) + 1);
  for (const [tag, n] of seen) {
    if (n > 1)
      checks.push({
        code: 'hashtag_hygiene',
        severity: 'warning',
        where: 'hashtags',
        message: `${tag} appears ${n} times`,
        match: tag,
      });
  }
  const firstLine = (content.thread?.[0] ?? text).split('\n')[0] ?? '';
  if (!firstLine.trim().startsWith('#') && tags.some((t) => firstLine.includes(t))) {
    checks.push({
      code: 'hashtag_hygiene',
      severity: 'warning',
      where: 'first line',
      message: 'a hashtag in the first line spends the hook on a label',
    });
  }
  return checks;
}

function linkChecks(input: QualityInput): QualityCheck[] {
  const { platform, format, content, limits } = input;
  const formatKey = textFormatKey(platform, format, (content.thread?.length ?? 0) > 1);
  const entry = limits.platforms[platform]?.formats[formatKey]?.links_clickable;
  if (!entry || entry.value !== false) return [];
  const found = content.text.match(URL_RE);
  if (!found) return [];
  return [
    {
      code: 'link_policy',
      severity: 'warning',
      where: 'text',
      message: `links in a ${platform} ${formatKey} are not clickable${entry.verified ? '' : ' (unverified)'}: point to the profile link instead`,
      match: found[0],
    },
  ];
}

/** Every quality check of one version, warnings first. */
export function checkQuality(input: QualityInput): QualityCheck[] {
  let lexicons: Lexicons;
  try {
    lexicons = input.lexicons ?? loadLexicons();
  } catch (error) {
    return [
      {
        code: 'slop',
        severity: 'info',
        where: 'text',
        message: `quality lexicons unavailable: ${error instanceof Error ? error.message : String(error)}`,
      },
    ];
  }
  const body = bodyText(input.content);
  const checks = [
    ...hookCheck(input, lexicons),
    ...captionChecks(input),
    ...ideaChecks(input, body),
    ...slopChecks(input, body, lexicons),
    ...readabilityChecks(input, body),
    ...hashtagChecks(input),
    ...linkChecks(input),
  ];
  const order = { error: 0, warning: 1, info: 2 } as const;
  return checks.sort((a, b) => order[a.severity] - order[b.severity]);
}

/**
 * The hook score of skills/_lib/hookscore.py, ported line by line so the server scores a draft's
 * hook exactly as the skill does: five properties strong hooks share (LENGTH, SPECIFICITY,
 * STAKES, FRONTLOAD, ADDRESS), each 0 to 100, and dealbreakers (greetings, preambles, begging for
 * attention, a hashtag or an emoji in the hook). English and Spanish word lists, accents
 * optional. Not a view predictor: a filter for weak hooks.
 *
 * Parity with the Python script is tested on the shared fixture
 * skills/_lib/tests/fixtures/hookscore_parity.json (both test suites read it). Python's `\b` is
 * Unicode-aware and JavaScript's is not, so word boundaries are written as lookarounds on
 * letters, digits and the underscore.
 */

const WPM = 165;
const W = '[\\p{L}\\p{N}_]';
const B_BEFORE = `(?<!${W})`;
const B_AFTER = `(?!${W})`;
const LETTERS = 'A-Za-zÀ-ÖØ-öø-ÿ';
const WORD_RE = new RegExp(`[${LETTERS}0-9$€£%'’-]+`, 'gu');
const NUMBER_SRC =
  `[$€£]\\s?\\d[\\d.,]*` +
  `|${B_BEFORE}\\d[\\d.,]*\\s?(?:%|k${B_AFTER}|m${B_AFTER}|x${B_AFTER}|hrs?${B_AFTER}|hours?${B_AFTER}|horas?${B_AFTER}|min${B_AFTER}|minutes?${B_AFTER}|minutos?${B_AFTER}` +
  `|sec${B_AFTER}|seconds?${B_AFTER}|segundos?${B_AFTER}|days?${B_AFTER}|d[ií]as?${B_AFTER}|weeks?${B_AFTER}|semanas?${B_AFTER}|months?${B_AFTER}|mes(?:es)?${B_AFTER}` +
  `|years?${B_AFTER}|a[nñ]os?${B_AFTER}|times${B_AFTER}|veces${B_AFTER})?`;
const NUMBER_RE = new RegExp(NUMBER_SRC, 'giu');
const NUMBER_AT_START = new RegExp(`^(?:${NUMBER_SRC})`, 'iu');
const PROPER_SRC = `(?<!^)(?<![.!?]\\s)${B_BEFORE}[A-ZÀ-ÖØ-Þ][a-zß-öø-ÿ]{2,}${B_AFTER}`;
const PROPER_RE = new RegExp(PROPER_SRC, 'gu');
// As Python's `re.match`: anchored at the word's start, where `(?<!^)` never holds.
const PROPER_AT_START = new RegExp(`^${PROPER_SRC}`, 'u');
const HASHTAG_RE = /(?:^|\s)#[\p{L}\p{N}_]+/u;
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
const THOUSANDS_RE = /(?<=\d)[.,](?=\d{3}(?!\d))/g;

/** Lower case, quotes stripped at the ends, accents removed: how the word lists are written. */
export function norm(token: string): string {
  return token
    .toLowerCase()
    .replace(/^['’]+|['’]+$/g, '')
    .normalize('NFD')
    .replace(/\p{Mn}/gu, '');
}

const set = (...items: string[]) => new Set(items);

const SPOKEN_NUMBERS = set(
  'zero',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'fifteen',
  'twenty',
  'thirty',
  'forty',
  'fifty',
  'hundred',
  'thousand',
  'million',
  'half',
  'double',
  'triple',
  'dozen',
  'twice',
  'cero',
  'dos',
  'tres',
  'cuatro',
  'cinco',
  'seis',
  'siete',
  'ocho',
  'nueve',
  'diez',
  'once',
  'doce',
  'quince',
  'veinte',
  'treinta',
  'cuarenta',
  'cincuenta',
  'cien',
  'ciento',
  'mil',
  'millon',
  'millones',
  'mitad',
  'doble',
  'triple',
  'docena',
);
const MONEY_WORDS = set(
  'dollars',
  'dollar',
  'euros',
  'euro',
  'pounds',
  'price',
  'cost',
  'costs',
  'fee',
  'fees',
  'invoice',
  'budget',
  'quote',
  'rent',
  'salary',
  'bill',
  'pesos',
  'dolares',
  'precio',
  'costo',
  'factura',
  'presupuesto',
  'alquiler',
  'sueldo',
  'cuota',
);
const STAKES = set(
  'never',
  'nobody',
  'no',
  'not',
  'nothing',
  'wrong',
  'mistake',
  'mistakes',
  'lost',
  'lose',
  'losing',
  'cost',
  'costs',
  'expensive',
  'broke',
  'broken',
  'risk',
  'danger',
  'dangerous',
  'careful',
  'truth',
  'lie',
  'secret',
  'hidden',
  'free',
  'paid',
  'pay',
  'saved',
  'save',
  'before',
  'until',
  'without',
  'but',
  'except',
  'problem',
  'fine',
  'worse',
  'worst',
  'hate',
  'regret',
  'should',
  'only',
  'still',
  'already',
  'vs',
  'versus',
  'really',
  'stop',
  'late',
  'urgent',
  'fail',
  'failed',
  'twice',
  "don't",
  'dont',
  "won't",
  'wont',
  "can't",
  'cant',
  "isn't",
  'isnt',
  "doesn't",
  'doesnt',
  'nunca',
  'jamas',
  'nadie',
  'ninguno',
  'ninguna',
  'ni',
  'mal',
  'error',
  'errores',
  'perdi',
  'perder',
  'pierde',
  'costo',
  'cuesta',
  'caro',
  'cara',
  'roto',
  'rota',
  'riesgo',
  'peligro',
  'cuidado',
  'ojo',
  'verdad',
  'mentira',
  'secreto',
  'gratis',
  'pague',
  'pagaste',
  'ahorrar',
  'antes',
  'hasta',
  'sin',
  'pero',
  'salvo',
  'problema',
  'multa',
  'peor',
  'deberias',
  'solo',
  'todavia',
  'ya',
  'tarde',
  'urgente',
);
const WEAK_OPENERS = [
  'so',
  'hi',
  'hello',
  'hey',
  'ok',
  'okay',
  'well',
  'today',
  'basically',
  'honestly',
  'um',
  'uh',
  'i want to',
  'i wanted to',
  'let me',
  'lets talk',
  'in this video',
  "in today's",
  'this is',
  'there is',
  'there are',
  'did you know',
  'have you ever',
  'one of',
  'what is',
  'here is',
  'bueno',
  'hola',
  'buenas',
  'buen dia',
  'gente',
  'hoy',
  'basicamente',
  'sinceramente',
  'eh',
  'a ver',
  'quiero',
  'les quiero',
  'vamos a',
  'les cuento',
  'te cuento',
  'en este',
  'esto es',
  'hay',
  'sabias que',
  'una de',
  'lo que',
  'la verdad',
  'entonces',
];
const IMPERATIVES = set(
  'stop',
  'check',
  'look',
  'watch',
  'save',
  'try',
  'use',
  'copy',
  'ask',
  'compare',
  'never',
  "don't",
  'dont',
  'do',
  'start',
  'skip',
  'avoid',
  'read',
  'write',
  'clean',
  'fix',
  'turn',
  'open',
  'close',
  'call',
  'keep',
  'remember',
  'pick',
  'choose',
  'revisa',
  'mira',
  'guarda',
  'fijate',
  'proba',
  'usa',
  'copia',
  'pregunta',
  'compara',
  'evita',
  'abri',
  'cerra',
  'limpia',
  'llama',
  'elegi',
  'deja',
  'nunca',
  'no',
);
const AMBIGUOUS_IMPERATIVES = set('no', 'nunca', 'never', 'do', 'turn', 'keep', 'pregunta');
const SECOND_PERSON = set(
  'you',
  'your',
  "you're",
  'youre',
  'yours',
  'yourself',
  'vos',
  'te',
  'tu',
  'tus',
  'tenes',
  'tienes',
  'sos',
  'eres',
  'usted',
  'ustedes',
  'podes',
  'puedes',
  'sabes',
  'necesitas',
  'queres',
  'quieres',
  'deberias',
);
const FIRST_PERSON = set(
  'i',
  "i'm",
  'im',
  'my',
  'we',
  "we're",
  'our',
  'us',
  'yo',
  'me',
  'mi',
  'mis',
  'nosotros',
  'nos',
  'nuestro',
  'nuestra',
);

const DEALBREAKERS: [RegExp, string][] = [
  [
    new RegExp(
      `^\\s*[¡!]?\\s*(?:hi|hello|hey (?:guys|everyone|there)|hola|buenas|buen d[ií]a|qu[eé] tal)${B_AFTER}`,
      'iu',
    ),
    'Greeting. Nobody opened the app to be greeted.',
  ],
  [
    new RegExp(
      `${B_BEFORE}(?:in (?:this|today'?s) (?:video|reel|post)|today i(?:'m| am) going to|i want to (?:talk|show|tell)|` +
        `en (?:este|el) (?:video|reel|post)|hoy (?:les|te) (?:traigo|quiero)|(?:les|te) voy a (?:contar|mostrar))${B_AFTER}`,
      'iu',
    ),
    'Preamble. Delete it and start with what you promise.',
  ],
  [
    /^\s*(?:don'?t scroll|stop scrolling|wait for it|watch (?:till|until) the end|no scrollees|no deslices|quedate hasta el final)/iu,
    'Begs for attention instead of earning it.',
  ],
  [HASHTAG_RE, 'Hashtag in the hook. Hashtags go at the end of the caption, if anywhere.'],
  [EMOJI_RE, 'Emoji in the hook. The on-screen line has room for words or an emoji, not both.'],
];

const clamp = (n: number) => Math.max(0, Math.min(100, n));

export function words(text: string): string[] {
  return text.replace(THOUSANDS_RE, '').match(WORD_RE) ?? [];
}

const tokens = (text: string) => words(text).map(norm);
const codePoints = (text: string) => [...text].length;

function checkLength(text: string): [number, string] {
  const n = words(text).length;
  const secs = n / (WPM / 60);
  const chars = codePoints(text.trim());
  let score: number;
  if (n >= 5 && n <= 13) score = 100;
  else if (n < 5) score = clamp(100 - (5 - n) * 20);
  else score = clamp(100 - (n - 13) * 11);
  if (chars > 65) score -= 12;
  return [
    clamp(score),
    `${n} words, ${chars} chars, ~${secs.toFixed(1)}s spoken (want 5-13 words)`,
  ];
}

function checkSpecificity(text: string, terms: ReadonlySet<string>): [number, string] {
  const nums = [...text.matchAll(NUMBER_RE)].map((m) => m[0].trim()).filter(Boolean);
  const propers = new Set([...text.matchAll(PROPER_RE)].map((m) => m[0]));
  const low = tokens(text);
  const inNums = new Set(nums.flatMap((n) => words(n).map(norm)));
  const spoken = low.filter((w) => (SPOKEN_NUMBERS.has(w) || MONEY_WORDS.has(w)) && !inNums.has(w));
  const nouns = [...new Set(low.filter((w) => terms.has(w)))].sort();
  const hits = nums.length + propers.size + spoken.length + Math.min(nouns.length, 1);
  const score = hits === 0 ? 15 : clamp(45 + hits * 30);
  const found = [
    ...nums.slice(0, 2),
    ...[...propers].sort().slice(0, 2),
    ...spoken.slice(0, 2),
    ...nouns.slice(0, 1),
  ].join(', ');
  return [
    score,
    `${hits} concrete marker(s)` +
      (found ? `: ${found}` : ' - no number, no name, nothing checkable'),
  ];
}

function checkStakes(text: string): [number, string] {
  const markers = [...new Set(tokens(text).filter((x) => STAKES.has(x)))].sort();
  if (/[$€£]\s?\d/u.test(text)) markers.push('a price');
  const n = markers.length;
  const score = n === 0 ? 20 : n === 1 ? 70 : 100;
  return [
    score,
    `${n} tension marker(s)` +
      (n ? `: ${markers.slice(0, 4).join(', ')}` : ' - nothing is at stake in this line'),
  ];
}

function checkFrontload(text: string, terms: ReadonlySet<string>): [number, string] {
  const w = words(text);
  if (w.length === 0) return [0, 'empty'];
  const low = w.map(norm);
  const head = `${low.slice(0, 4).join(' ')} `;
  let penalty = 0;
  let hit: string | null = null;
  for (const weak of WEAK_OPENERS) {
    if (head.startsWith(`${norm(weak)} `)) {
      penalty = 30;
      hit = weak;
      break;
    }
  }
  let payload: number | null = null;
  for (let i = 0; i < low.length; i++) {
    const token = low[i] ?? '';
    const word = w[i] ?? '';
    if (
      STAKES.has(token) ||
      SPOKEN_NUMBERS.has(token) ||
      MONEY_WORDS.has(token) ||
      terms.has(token) ||
      NUMBER_AT_START.test(word) ||
      (i > 0 && PROPER_AT_START.test(word))
    ) {
      payload = i;
      break;
    }
  }
  let base: number;
  let where: string;
  if (payload === null) [base, where] = [30, 'no payload word anywhere in the line'];
  else if (payload <= 3) [base, where] = [100, `payload at word ${payload + 1}`];
  else if (payload <= 6) [base, where] = [70, `payload at word ${payload + 1}, could move forward`];
  else [base, where] = [40, `payload at word ${payload + 1}, too late`];
  return [clamp(base - penalty), where + (hit ? `; weak opener "${hit}"` : '')];
}

function checkAddress(text: string): [number, string] {
  const low = tokens(text);
  if (low.some((x) => SECOND_PERSON.has(x))) return [100, 'speaks to the viewer'];
  const first = low[0];
  if (first !== undefined && IMPERATIVES.has(first)) return [90, `imperative opener ("${first}")`];
  const later = low.slice(1).filter((x) => IMPERATIVES.has(x) && !AMBIGUOUS_IMPERATIVES.has(x));
  if (later.length > 0) return [90, `imperative ("${later[0]}")`];
  if (low.some((x) => FIRST_PERSON.has(x))) return [70, 'first person, no viewer named'];
  return [35, 'third person, nobody in the room'];
}

export const HOOK_CHECKS = ['LENGTH', 'SPECIFICITY', 'STAKES', 'FRONTLOAD', 'ADDRESS'] as const;
export type HookCheck = (typeof HOOK_CHECKS)[number];

export interface HookScore {
  checks: Record<HookCheck, { score: number; detail: string }>;
  weakest: HookCheck;
  flags: string[];
  /** 0 to 100, unrounded. */
  score: number;
  verdict: 'STRONG' | 'OK' | 'WEAK';
}

/** Scores one hook, as `hookscore.run`. `terms`: extra concrete nouns of the brand, normalised. */
export function scoreHook(text: string, terms: ReadonlySet<string> = new Set()): HookScore {
  const results: Record<HookCheck, [number, string]> = {
    LENGTH: checkLength(text),
    SPECIFICITY: checkSpecificity(text, terms),
    STAKES: checkStakes(text),
    FRONTLOAD: checkFrontload(text, terms),
    ADDRESS: checkAddress(text),
  };
  const flags = DEALBREAKERS.filter(([pattern]) => pattern.test(text)).map(([, msg]) => msg);
  const scores = HOOK_CHECKS.map((c) => results[c][0]);
  const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
  const min = Math.min(...scores);
  const overall = clamp(mean * 0.6 + min * 0.4 - flags.length * 15);
  const verdict =
    overall >= 70 && min >= 55 && flags.length === 0 ? 'STRONG' : overall >= 50 ? 'OK' : 'WEAK';
  let weakest: HookCheck = 'LENGTH';
  for (const c of HOOK_CHECKS) if (results[c][0] < results[weakest][0]) weakest = c;
  const checks = Object.fromEntries(
    HOOK_CHECKS.map((c) => [c, { score: results[c][0], detail: results[c][1] }]),
  ) as HookScore['checks'];
  return { checks, weakest, flags, score: overall, verdict };
}

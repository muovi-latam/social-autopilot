---
name: social-humanize
description: >-
  Edit any draft (caption, script, thread, post, comment, reply, DM) so it
  reads in the brand's own voice: strip invisible characters and typographic
  noise, replace stock phrasing ("in today's fast-paced world", "leverage",
  "en la era digital"), flag structural tells for a rewrite, and run a
  five-signal style check. Use when asked to "humanize", "make it sound like
  us", "less robotic", "de-slop this", "sounds like ChatGPT", or before any
  draft is shown as final. A style edit, not a way to hide AI use.
---

# social-humanize

Read `../_shared/RULES.md` first. Two scripts in `../_lib/`:

```bash
L=../_lib   # installed: .claude/skills/_lib
python3 $L/humanize.py draft.txt --brand <brand> --report -o clean.txt
python3 $L/detect.py draft.txt clean.txt --brand <brand>     # before and after
```

Both read `../_lib/slop.json` (generic English and Spanish stock phrasing)
and the brand kit: the `language` of the audience in `audiences.yaml` (for
`--platform`, else the first audience) picks the lexicon, and `banned_words`
from `rules.yaml` lower the VOICE signal. Pass words `voice.md` asks for with
`--prefer`. The brand's rules are enforced by `lint_post.py`, not here.

## What this is, honestly

An editing aid. It removes what makes any draft worse to read, whoever wrote
it. It is **not** an AI detector and **not** a way to get past one. Never call
a text "undetectable" or promise any detector's verdict. Posts made with AI
help keep every disclosure `rules.yaml` and the platform require.

## Fixed automatically

1. Invisible characters (zero-width, soft hyphen, BOM, tag characters) and
   hard spaces.
2. Typography: em dash to comma, curly quotes to straight, ellipsis to three
   dots, bullets to hyphens. Skip with `--keep-typography` if `voice.md` says
   the brand uses them. ¿ ¡ « » are never touched.
3. Stock phrasing for the draft's language. URLs, emails, @mentions,
   #hashtags and `{{placeholders}}` are never rewritten.

## Flagged, rewritten by you

"It's not just X, it's Y", "not only... but also", staged one-line reveals
("The result?"), "Did you know" openers, essay closers, triads, emoji bullets,
hashtag walls, shouted words, engagement-bait questions, even sentence
length. Rewrite each flagged line keeping its meaning, in the voice of
`voice.md` (its good/bad examples are the target).

## The five signals (`detect.py`)

VARIETY (sentence-length variation), SPECIFICITY (numbers, names, dates per
100 words), STOCK (stock phrasing density), TYPOGRAPHY (invisible characters,
dashes), VOICE (pronouns, brand-preferred vs avoided words, structural
tells). PASS needs 70+ overall with no signal under 55.

## Order

1. `humanize.py ... --report -o clean.txt`.
2. Rewrite the structural flags by hand, in the brand's voice.
3. `detect.py draft.txt clean.txt` to show the delta.
4. Not PASS: fix the weakest signal and repeat. Two rounds is normal; five
   means the draft needs a new angle, not more passes. Specificity is fixed
   with real facts from the sources, never invented ones.
5. Hand back to the calling skill for `lint_post.py`. Show the cleaned text
   and the score together, never the score alone.

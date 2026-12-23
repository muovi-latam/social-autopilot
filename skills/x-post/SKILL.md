---
name: x-post
description: >-
  Write and lint a single post on X for the brand: one idea in 280 weighted
  characters (or a long post for Premium accounts), a concrete first line,
  link handling and at most one or two hashtags, checked with X's weighted
  count and the brand's rules.yaml. Use when asked for "a tweet", "an X
  post", "post this on X", "shorten this for X", or when an X slot from
  social-plan needs text. For several connected posts use x-thread.
---

# x-post

Read `../_shared/RULES.md` first.

```bash
python3 ../_lib/lint_post.py --platform x --brand <brand> post.txt
python3 ../_lib/lint_post.py --platform x --brand <brand> --premium long.txt   # Premium long post
```

## Counting

X counts **weighted** characters (verified, docs.x.com): 280 per post; every
URL counts 23 whatever its length; emoji count 2; CJK characters count 2.
The linter applies those weights. Premium accounts can post up to 25,000
characters (help centre); the timeline still shows only the start, so the
first 280 must work alone.

## What works

- **One idea, said once.** The first line is the post; the rest supports it.
- **Concrete**: a number from a source, a named thing, a date. Score the
  first line with `python3 ../_lib/hookscore.py --hook "<line>"`.
- **Native**: an image, a short video or a chart beats a bare link. A link
  post loses most of its words to the preview; say why it is worth the click.
- **Hashtags**: zero to two, only if people really follow that tag.
- **Formats**: a claim, a tip, a sourced number with what it means, a
  question that people can answer in a word, a before/after image, a short
  demo video.
- **Threads** are a different format: `x-thread`.

## Rules on top of the shared ones

- No mentions of accounts that did not agree; never reply-tag a competitor
  or anyone in `never_mention`.
- Quote posts of other accounts add something; never dunk.
- No engagement bait ("RT if you agree").
- AI images carry the brand's disclosure (`--ai-image` / `--ai-video`).

## Output

Two versions of different shapes (e.g. a claim and a question), each with its
weighted count, through `social-humanize` and `lint_post.py`, then:

```
X POST READY
count:     211 / 280 weighted
media:     one photo, alt text written
lint:      READY
```

Review it and post it yourself.

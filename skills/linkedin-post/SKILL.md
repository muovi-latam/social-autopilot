---
name: linkedin-post
description: >-
  Write and lint a LinkedIn text or image post for the brand's Page or a
  founder's profile: the first lines that survive "...more", one idea with
  evidence from the brand's own work, short paragraphs, one ask, checked
  against the 3,000-character limit and the brand's rules.yaml. Use when
  asked for "a LinkedIn post", "post this on LinkedIn", "a founder post",
  "share our release on LinkedIn", or when a LinkedIn slot from social-plan
  needs text.
---

# linkedin-post

Read `../_shared/RULES.md` first.

```bash
python3 ../_lib/lint_post.py --platform linkedin --brand <brand> post.txt
```

## What works on LinkedIn

People read LinkedIn for work: what someone learned, built, measured or got
wrong, said plainly. A post earns attention with a specific situation and a
lesson the reader can use, not with announcements.

## The shape

```
Lines 1-2  before "...more" (about 210 characters, an unverified heuristic):
           the situation or the result, concrete. No "I'm excited to announce".
Body       short paragraphs of one to three lines; a list only for a real sequence.
           Evidence: what happened, the number (sourced), what changed.
Lesson     the one thing the reader can take away.
Ask        ONE question people can answer from their own work, or the brand's offer.
Hashtags   0 to 3, specific.
```

Limit 3,000 characters (verified, help centre); most good posts are 600 to
1,300. Over 3,000 it is an article (`linkedin-article`). Sequences of slides
are document posts (`linkedin-document`).

## Page or person?

- **Page posts** speak as the brand ("we").
- **Founder or staff posts** speak as that person ("I"), drafted only at
  their request, approved by them, about things they did. Never write a
  first-person story a person did not live (`RULES.md` section 8).

## Rules on top of the shared ones

- Tag people or companies only with their agreement; never tag to fish for
  reach.
- Links: LinkedIn shows a preview; say why the click is worth it. Some
  brands put the link in the first comment: follow `voice.md`.
- No engagement pods, no "comment YES to get the guide" unless the brand
  really sends it, by hand.
- No customer names or logos without written consent.

## Output

The copy-ready post through `social-humanize` and the linter, image list or
alt text if any, then:

```
LINKEDIN POST READY
before more: 198 of ~210 chars
length:      1,140 / 3,000
ask:         one question
lint:        READY
```

Review it and post it yourself.
